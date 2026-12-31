import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { ensureDockerReady, ensureImageExists, prepareAuthSnapshot } from '../lib/auth-snapshot.js';
import { parsePiEventsFile } from '../lib/pi-events.js';
import { resolveSkillSpecs, type ResolvedSkill } from '../lib/skill-resolver.js';

export interface PiDockerProviderConfig {
  label?: string;
  model?: string;
  thinking?: string;
  skills?: string | string[];
  invocation?: 'auto' | 'manual' | 'raw';
  image?: string;
  timeoutMs?: number;
  cpus?: string;
  memory?: string;
  pidsLimit?: string;
  runRoot?: string;
  fixtureDir?: string;
  verifierDir?: string;
  noTools?: boolean;
  contextFiles?: boolean;
  skipAuthPreflight?: boolean;
}

interface PromptfooCallContext {
  vars?: Record<string, unknown>;
  prompt?: { raw?: string; label?: string };
  test?: { description?: string; metadata?: Record<string, unknown> };
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'run';
}

function runDockerCommand(args: string[], timeoutMs: number): Promise<{ code: number; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let timedOut = false;

    child.stderr.on('data', (chunk) => {
      if (stderr.length < 16000) stderr += chunk.toString('utf8');
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, 5000);
    }, timeoutMs);

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stderr, timedOut });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 127, stderr: err.message, timedOut: false });
    });
  });
}

function buildEffectivePrompt(
  rawPrompt: string,
  skills: ResolvedSkill[],
  invocation: 'auto' | 'manual' | 'raw'
): string {
  if (invocation !== 'manual' || skills.length === 0) {
    return rawPrompt;
  }
  const primary = skills[0];
  const prefix = `/skill:${primary.name}`;
  if (rawPrompt.trimStart().startsWith(prefix)) {
    return rawPrompt;
  }
  return `${prefix} ${rawPrompt}`;
}

function writeTrialSummary(
  outDir: string,
  info: {
    caseId: string;
    label: string;
    model: string;
    thinking: string;
    skills: ResolvedSkill[];
    effectivePrompt: string;
    trajectory: ReturnType<typeof parsePiEventsFile>;
    meta: Record<string, unknown>;
    verify: Record<string, unknown> | null;
    diffPatch: string;
  }
): void {
  const lines = [
    `# Trial Summary: ${info.caseId} (${info.label})`,
    '',
    `- **Model**: \`${info.model || 'default'}\` (thinking: \`${info.thinking || 'default'}\`)`,
    `- **Configured Skills**: ${info.skills.length ? info.skills.map((s) => `\`${s.name}\``).join(', ') : '(none)'}`,
    `- **Triggered Skills**: ${info.trajectory.skillCalls.length ? info.trajectory.skillCalls.map((s) => `\`${s}\``).join(', ') : '(none)'}`,
    `- **Turns / Tool Calls**: ${info.trajectory.turns} turns / ${info.trajectory.toolCalls.length} tool calls (${info.trajectory.bashCommands.length} bash)`,
    `- **Tokens / Cost**: ${info.trajectory.tokenUsage.total} tokens (prompt=${info.trajectory.tokenUsage.prompt}, completion=${info.trajectory.tokenUsage.completion}, cached=${info.trajectory.tokenUsage.cached}) | $${info.trajectory.cost.toFixed(5)}`,
    `- **Duration**: ${String(info.meta.durationMs ?? 0)} ms (exit=${String(info.meta.exitCode ?? '?')}, timedOut=${String(info.meta.timedOut ?? false)})`,
    '',
    '## Effective Prompt',
    '```text',
    info.effectivePrompt,
    '```',
    '',
    '## Bash Commands',
    ...(info.trajectory.bashCommands.length
      ? info.trajectory.bashCommands.map(
          (b, idx) => `${idx + 1}. [tc#${b.index}${b.isError ? ' FAIL' : ' OK'}] \`${b.command}\``
        )
      : ['(none)']),
    '',
    '## Verifier Result',
    '```json',
    JSON.stringify(info.verify, null, 2),
    '```',
    '',
    '## Final Output',
    info.trajectory.finalOutput || '(empty)',
    '',
    '## Diff',
    '```diff',
    info.diffPatch.slice(0, 12000) || '(no diff)',
    '```',
  ];
  fs.writeFileSync(path.join(outDir, 'summary.md'), lines.join('\n'));
}

export default class PiDockerProvider {
  private readonly cfg: PiDockerProviderConfig;

  constructor(options: { id?: string; label?: string; config?: PiDockerProviderConfig } = {}) {
    this.cfg = {
      ...(options.config || {}),
      label: options.label || options.config?.label,
    };
  }

  id(): string {
    return (
      this.cfg.label ||
      `pi-docker:${this.cfg.model || 'default'}:${Array.isArray(this.cfg.skills) ? this.cfg.skills.join('+') : this.cfg.skills || 'none'}`
    );
  }

  async callApi(prompt: string, context?: PromptfooCallContext) {
    ensureDockerReady();
    const image = this.cfg.image || process.env.SKILLS_EVAL_IMAGE || 'skills-eval-base:latest';
    ensureImageExists(image);

    const vars = context?.vars || {};
    const caseId = String(vars.caseId || vars.id || context?.test?.description || 'case');
    const fixtureVar = typeof vars.fixtureDir === 'string' ? vars.fixtureDir : this.cfg.fixtureDir;
    const verifierVar = typeof vars.verifierDir === 'string' ? vars.verifierDir : this.cfg.verifierDir;
    const invocation =
      (typeof vars.invocation === 'string' ? vars.invocation : this.cfg.invocation) || 'auto';

    const resolvedSkills = resolveSkillSpecs(this.cfg.skills);
    const effectivePrompt = buildEffectivePrompt(
      prompt,
      resolvedSkills,
      invocation as 'auto' | 'manual' | 'raw'
    );

    const scriptsDir = fileURLToPath(new URL('../../docker/', import.meta.url));

    const runBatchId = process.env.SKILLS_EVAL_RUN_ID || new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const runRoot = path.resolve(this.cfg.runRoot || path.join(process.cwd(), 'runs', runBatchId));
    const trialSlug = `${slugify(caseId)}__${slugify(this.id())}__${crypto.randomBytes(3).toString('hex')}`;
    const trialDir = path.join(runRoot, trialSlug);
    const inDir = path.join(trialDir, 'in');
    const outDir = path.join(trialDir, 'out');
    fs.mkdirSync(inDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(inDir, 'prompt.txt'), effectivePrompt, 'utf8');

    const timeoutMs = this.cfg.timeoutMs || Number(process.env.SKILLS_EVAL_TIMEOUT_MS || '240000');
    const containerName = `skills-eval-${crypto.randomBytes(4).toString('hex')}`;

    const dockerArgs = [
      'run',
      '--rm',
      '--name',
      containerName,
      '--cpus',
      this.cfg.cpus || '2',
      '--memory',
      this.cfg.memory || '4g',
      '--pids-limit',
      this.cfg.pidsLimit || '256',
      '-v',
      `${inDir}:/in:ro`,
      '-v',
      `${outDir}:/out:rw`,
      '-v',
      `${scriptsDir}entrypoint.mjs:/opt/skills-eval/entrypoint.mjs:ro`,
      '-e', `EVAL_CONTEXT_FILES=${this.cfg.contextFiles ? '1' : '0'}`,
      '-e', `EVAL_CASE_ID=${caseId}`,
      '-e',
      `EVAL_MODEL=${this.cfg.model || ''}`,
      '-e',
      `EVAL_THINKING=${this.cfg.thinking || ''}`,
      '-e',
      `EVAL_TIMEOUT_MS=${timeoutMs}`,
      '-e',
      `EVAL_NO_TOOLS=${this.cfg.noTools ? '1' : '0'}`,
    ];

    if (fixtureVar) {
      const absFixture = path.resolve(fixtureVar);
      if (!fs.existsSync(absFixture)) {
        throw new Error(`Fixture directory does not exist: ${absFixture}`);
      }
      dockerArgs.push('-v', `${absFixture}:/fixture:ro`);
    }

    const containerSkillPaths: string[] = [];
    for (const skill of resolvedSkills) {
      dockerArgs.push('-v', `${skill.hostDir}:${skill.containerDir}:ro`);
      containerSkillPaths.push(skill.containerDir);
    }
    dockerArgs.push('-e', `EVAL_SKILL_PATHS=${containerSkillPaths.join(',')}`);

    for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'DEEPSEEK_API_KEY', 'OPENCODE_API_KEY']) {
      if (!this.cfg.model?.startsWith('openai-codex/') && process.env[key]) {
        dockerArgs.push('-e', key);
      }
    }

    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-eval-auth-'));
    let execRes;
    try {
      const auth = prepareAuthSnapshot({
        model: this.cfg.model, skipPreflight: this.cfg.skipAuthPreflight,
        snapshotDir: temp,
      });
      dockerArgs.push('-v', `${auth}:/pi-auth-ro:ro`, image);
      execRes = await runDockerCommand(dockerArgs, timeoutMs + 30000);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }

    // Phase 2: Run hidden verifier in a separate --network=none container (agent never saw /verifier)
    let verifyResult: Record<string, unknown> | null = null;
    if (verifierVar) {
      const absVerifier = path.resolve(verifierVar);
      if (fs.existsSync(absVerifier)) {
        const verifyArgs = [
          'run',
          '--rm',
          '--network=none',
          '--cpus',
          '2',
          '--memory',
          '2g',
          '--pids-limit',
          '128',
          '--entrypoint',
          'node',
          '-v',
          `${outDir}:/out:rw`,
          '-v',
          `${absVerifier}:/verifier:ro`,
          '-v', `${scriptsDir}:/opt/skills-eval:ro`,
          ...(fixtureVar ? ['-v', `${path.resolve(fixtureVar)}:/original:ro`] : []),
          '-e',
          `EVAL_CASE_ID=${caseId}`,
          image,
          '/opt/skills-eval/verify-entrypoint.mjs',
        ];
        await runDockerCommand(verifyArgs, 60000);
        const verifyJsonPath = path.join(outDir, 'verify.json');
        if (fs.existsSync(verifyJsonPath)) {
          verifyResult = JSON.parse(fs.readFileSync(verifyJsonPath, 'utf8')) as Record<string, unknown>;
        }
      }
    }

    const eventsPath = path.join(outDir, 'pi-events.jsonl');
    const metaPath = path.join(outDir, 'meta.json');
    const diffPath = path.join(outDir, 'diff.patch');
    const stderrPath = path.join(outDir, 'pi-stderr.log');

    const meta: Record<string, unknown> = fs.existsSync(metaPath)
      ? (JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>)
      : { exitCode: execRes.code, timedOut: execRes.timedOut, stderr: execRes.stderr };

    const diffPatch = fs.existsSync(diffPath) ? fs.readFileSync(diffPath, 'utf8') : '';
    const piStderr = fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, 'utf8') : '';
    const trajectory = parsePiEventsFile(eventsPath);

    writeTrialSummary(outDir, {
      caseId,
      label: this.id(),
      model: this.cfg.model || trajectory.model || '',
      thinking: this.cfg.thinking || trajectory.thinkingLevel || '',
      skills: resolvedSkills,
      effectivePrompt,
      trajectory,
      meta,
      verify: verifyResult,
      diffPatch,
    });

    const hasFatalError =
      !trajectory.finalOutput || meta.timedOut || Number(meta.exitCode || 0) !== 0 || execRes.code !== 0;
    if (hasFatalError) {
      return {
        error: `Pi container failed (exit=${String(meta.exitCode ?? execRes.code)}): ${(piStderr || execRes.stderr).slice(0, 1200)}`,
        metadata: {
          caseId,
          runDir: trialDir,
          meta,
          verify: verifyResult,
        },
      };
    }

    return {
      output: trajectory.finalOutput,
      tokenUsage: {
        prompt: trajectory.tokenUsage.prompt,
        completion: trajectory.tokenUsage.completion,
        cached: trajectory.tokenUsage.cached,
        total: trajectory.tokenUsage.total,
      },
      cost: trajectory.cost,
      metadata: {
        caseId,
        label: this.id(),
        model: this.cfg.model || trajectory.model,
        observedModel: trajectory.model,
        observedProvider: trajectory.provider,
        thinking: this.cfg.thinking || trajectory.thinkingLevel,
        skillsConfigured: resolvedSkills.map((s) => s.name),
        skillCalls: trajectory.skillCalls,
        skillInvocations: trajectory.skillInvocations,
        toolCallsCount: trajectory.toolCalls.length,
        turns: trajectory.turns,
        bashCommands: trajectory.bashCommands.map((b) => ({
          index: b.index,
          command: b.command.slice(0, 300),
          isError: b.isError,
        })),
        filesRead: trajectory.filesRead,
        filesEdited: trajectory.filesEdited,
        firstBashIndex: trajectory.firstBashIndex,
        firstFailingBashIndex: trajectory.firstFailingBashIndex,
        firstEditIndex: trajectory.firstEditIndex,
        durationMs: Number(meta.durationMs || 0),
        timedOut: Boolean(meta.timedOut),
        exitCode: Number(meta.exitCode || 0),
        git: meta.git || {},
        verify: verifyResult,
        diffSnippet: diffPatch.slice(0, 4000),
        runDir: trialDir,
        summaryPath: path.join(outDir, 'summary.md'),
        eventsPath,
      },
    };
  }
}
