import { spawn } from 'node:child_process';
import { parsePiEventsText } from '../lib/pi-events.js';

export interface PiJudgeConfig {
  mode?: 'pi' | 'openai-api' | 'gemini-api' | 'opencode-api';
  model?: string;
  thinking?: string;
  timeoutMs?: number;
  baseUrl?: string;
}

function unwrapJsonFence(text: string): string {
  const trimmed = text.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i);
  if (fenceMatch) return fenceMatch[1].trim();
  return trimmed;
}

function runHostPiNoTools(prompt: string, model: string, thinking: string, timeoutMs: number): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    const args = [
      '-p',
      '--mode',
      'json',
      '--no-session',
      '--no-tools',
      '--no-skills',
      '--no-extensions',
      '--no-mcp',
      '--no-context-files',
    ];
    if (model) args.push('--model', model);
    if (thinking) args.push('--thinking', thinking);
    args.push('--', prompt);

    const env = { ...process.env };
    for (const k of Object.keys(env)) {
      if (k.startsWith('HERDR_') || k.startsWith('SY_') || k.startsWith('ANCHOR_')) {
        delete env[k];
      }
    }

    const child = spawn('pi', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
    }, timeoutMs);

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code: code ?? 1 });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ stdout: '', stderr: err.message, code: 127 });
    });
  });
}

async function callOpenAiCompatible(
  prompt: string,
  baseUrl: string,
  apiKey: string,
  model: string,
  timeoutMs: number
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 400)}`);
    }
    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const text = unwrapJsonFence(data.choices?.[0]?.message?.content || '');
    return {
      output: text,
      tokenUsage: {
        prompt: data.usage?.prompt_tokens || 0,
        completion: data.usage?.completion_tokens || 0,
        total: data.usage?.total_tokens || 0,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

async function callGeminiApi(prompt: string, apiKey: string, model: string, timeoutMs: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0 },
      }),
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 400)}`);
    }
    const data = (await resp.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
    };
    const rawText = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('\n');
    return {
      output: unwrapJsonFence(rawText),
      tokenUsage: {
        prompt: data.usageMetadata?.promptTokenCount || 0,
        completion: data.usageMetadata?.candidatesTokenCount || 0,
        total: data.usageMetadata?.totalTokenCount || 0,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

export default class PiJudgeProvider {
  private readonly cfg: PiJudgeConfig;

  constructor(options: { config?: PiJudgeConfig } = {}) {
    this.cfg = options.config || {};
  }

  private resolveMode(): 'pi' | 'openai-api' | 'gemini-api' | 'opencode-api' {
    const envMode = process.env.EVAL_JUDGE_MODE as PiJudgeConfig['mode'] | undefined;
    return envMode || this.cfg.mode || 'pi';
  }

  private resolveModel(mode: string): string {
    if (process.env.EVAL_JUDGE_MODEL) return process.env.EVAL_JUDGE_MODEL;
    if (this.cfg.model) return this.cfg.model;
    if (mode === 'gemini-api') return 'gemini-2.5-flash';
    if (mode === 'openai-api') return 'gpt-4.1-mini';
    return 'deepseek/deepseek-flash';
  }

  id(): string {
    const mode = this.resolveMode();
    return `pi-judge:${mode}:${this.resolveModel(mode)}`;
  }

  async callApi(prompt: string) {
    const mode = this.resolveMode();
    const model = this.resolveModel(mode);
    const timeoutMs = this.cfg.timeoutMs || 120000;

    if (mode === 'openai-api') {
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) return { error: 'EVAL_JUDGE_MODE=openai-api requires OPENAI_API_KEY' };
      return callOpenAiCompatible(
        prompt,
        this.cfg.baseUrl || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
        apiKey,
        model,
        timeoutMs
      );
    }

    if (mode === 'opencode-api') {
      const apiKey = process.env.OPENCODE_API_KEY;
      const baseUrl = this.cfg.baseUrl || process.env.OPENCODE_BASE_URL;
      if (!apiKey || !baseUrl) {
        return { error: 'EVAL_JUDGE_MODE=opencode-api requires OPENCODE_API_KEY and OPENCODE_BASE_URL' };
      }
      return callOpenAiCompatible(prompt, baseUrl, apiKey, model, timeoutMs);
    }

    if (mode === 'gemini-api') {
      const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
      if (!apiKey) return { error: 'EVAL_JUDGE_MODE=gemini-api requires GEMINI_API_KEY' };
      return callGeminiApi(prompt, apiKey, model, timeoutMs);
    }

    // Default: reuse local `pi` subscriptions with --no-tools (zero extra API key required)
    const thinking = process.env.EVAL_JUDGE_THINKING || this.cfg.thinking || 'off';
    const res = await runHostPiNoTools(prompt, model, thinking, timeoutMs);
    const parsed = parsePiEventsText(res.stdout);
    if (!parsed.finalOutput) {
      return {
        error: `pi-judge failed (exit=${res.code}): ${res.stderr.slice(0, 800)}`,
      };
    }

    return {
      output: unwrapJsonFence(parsed.finalOutput),
      tokenUsage: {
        prompt: parsed.tokenUsage.prompt,
        completion: parsed.tokenUsage.completion,
        cached: parsed.tokenUsage.cached,
        total: parsed.tokenUsage.total,
      },
      cost: parsed.cost,
    };
  }
}
