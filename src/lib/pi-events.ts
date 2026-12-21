import fs from 'node:fs';

export interface ParsedToolCall {
  index: number;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  resultText: string;
  isError: boolean;
  durationMs?: number;
  turnIndex: number;
}

export interface ParsedBashCommand {
  index: number;
  command: string;
  outputSnippet: string;
  isError: boolean;
  turnIndex: number;
}

export interface ParsedSkillInvocation {
  name: string;
  mode: 'auto' | 'explicit';
  path?: string;
  toolIndex?: number;
}

export interface PiTokenUsage {
  prompt: number;
  completion: number;
  cached: number;
  reasoning: number;
  total: number;
}

export interface ParsedPiTrajectory {
  finalOutput: string;
  allAssistantTexts: string[];
  toolCalls: ParsedToolCall[];
  bashCommands: ParsedBashCommand[];
  filesRead: string[];
  filesEdited: string[];
  skillCalls: string[];
  skillInvocations: ParsedSkillInvocation[];
  firstBashIndex: number;
  firstFailingBashIndex: number;
  firstEditIndex: number;
  turns: number;
  tokenUsage: PiTokenUsage;
  cost: number;
  model?: string;
  provider?: string;
  thinkingLevel?: string;
  stopReason?: string;
  parseErrors: number;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (item && typeof item === 'object' && 'type' in item) {
      const rec = item as Record<string, unknown>;
      if (rec.type === 'text' && typeof rec.text === 'string') {
        parts.push(rec.text);
      }
    }
  }
  return parts.join('\n').trim();
}

function extractToolResultText(result: unknown): string {
  if (typeof result === 'string') return result;
  if (!result || typeof result !== 'object') return '';
  const rec = result as Record<string, unknown>;
  if ('content' in rec) {
    return extractTextFromContent(rec.content);
  }
  try {
    return JSON.stringify(result);
  } catch {
    return '';
  }
}

function extractSkillNameFromPath(p: string): string | null {
  const match = p.match(/(?:^|\/)([^/]+)\/SKILL\.md(?:\s|$|["'])/);
  return match ? match[1] : null;
}

function extractExplicitSkillsFromUserText(text: string): ParsedSkillInvocation[] {
  const found: ParsedSkillInvocation[] = [];
  // Pi expands /skill:<name> into <skill name="..." location="...">
  const xmlRe = /<skill\s+[^>]*name="([^"]+)"(?:\s+location="([^"]+)")?/g;
  let m: RegExpExecArray | null;
  while ((m = xmlRe.exec(text)) !== null) {
    found.push({ name: m[1], mode: 'explicit', path: m[2] });
  }
  // Fallback if raw /skill:<name> appears at start of message
  const slashMatch = text.match(/^\/skill:([a-zA-Z0-9._-]+)/);
  if (slashMatch && !found.some((f) => f.name === slashMatch[1])) {
    found.push({ name: slashMatch[1], mode: 'explicit' });
  }
  return found;
}

export function parsePiEventsText(jsonl: string): ParsedPiTrajectory {
  const lines = jsonl.split('\n');
  let parseErrors = 0;
  let turns = 0;
  let currentTurn = 0;

  const allAssistantTexts: string[] = [];
  const toolCalls: ParsedToolCall[] = [];
  const toolCallById = new Map<string, ParsedToolCall>();
  const bashCommands: ParsedBashCommand[] = [];
  const filesRead: string[] = [];
  const filesEdited: string[] = [];
  const skillInvocations: ParsedSkillInvocation[] = [];
  const skillSeen = new Set<string>();

  const tokenUsage: PiTokenUsage = {
    prompt: 0,
    completion: 0,
    cached: 0,
    reasoning: 0,
    total: 0,
  };
  let cost = 0;
  let model: string | undefined;
  let provider: string | undefined;
  let thinkingLevel: string | undefined;
  let stopReason: string | undefined;
  let agentEndFinalText = '';

  const recordSkill = (inv: ParsedSkillInvocation) => {
    const key = `${inv.mode}:${inv.name}`;
    if (!skillSeen.has(key)) {
      skillSeen.add(key);
      skillInvocations.push(inv);
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      parseErrors += 1;
      continue;
    }

    const type = ev.type;

    if (type === 'turn_start') {
      currentTurn += 1;
    } else if (type === 'turn_end') {
      turns += 1;
    } else if (type === 'message_end' && ev.message && typeof ev.message === 'object') {
      const msg = ev.message as Record<string, unknown>;
      if (msg.role === 'user') {
        const userText = extractTextFromContent(msg.content);
        for (const inv of extractExplicitSkillsFromUserText(userText)) {
          recordSkill(inv);
        }
      } else if (msg.role === 'assistant') {
        const text = extractTextFromContent(msg.content);
        if (text) allAssistantTexts.push(text);
        if (typeof msg.model === 'string') model = msg.model;
        if (typeof msg.provider === 'string') provider = msg.provider;
        if (typeof msg.thinkingLevel === 'string') thinkingLevel = msg.thinkingLevel;
        if (typeof msg.stopReason === 'string') stopReason = msg.stopReason;

        const usage = msg.usage as Record<string, unknown> | undefined;
        if (usage && typeof usage === 'object') {
          tokenUsage.prompt += Number(usage.input || 0);
          tokenUsage.completion += Number(usage.output || 0);
          tokenUsage.cached += Number(usage.cacheRead || 0);
          tokenUsage.reasoning += Number(usage.reasoning || 0);
          tokenUsage.total += Number(usage.totalTokens || 0);
          const c = usage.cost as Record<string, unknown> | undefined;
          if (c && typeof c === 'object') {
            cost += Number(c.total || 0);
          }
        }
      }
    } else if (type === 'tool_execution_start') {
      const toolName = String(ev.toolName || '');
      const toolCallId = String(ev.toolCallId || `tc-${toolCalls.length}`);
      const args = (ev.args && typeof ev.args === 'object' ? ev.args : {}) as Record<string, unknown>;
      const tc: ParsedToolCall = {
        index: toolCalls.length,
        toolCallId,
        toolName,
        args,
        resultText: '',
        isError: false,
        turnIndex: currentTurn,
      };
      toolCalls.push(tc);
      toolCallById.set(toolCallId, tc);

      if (toolName === 'read') {
        const p = String(args.path || args.file_path || '');
        if (p) {
          filesRead.push(p);
          const skillName = extractSkillNameFromPath(p);
          if (skillName) {
            recordSkill({ name: skillName, mode: 'auto', path: p, toolIndex: tc.index });
          }
        }
      } else if (toolName === 'edit' || toolName === 'write') {
        const p = String(args.path || args.file_path || '');
        if (p) filesEdited.push(p);
      } else if (toolName === 'bash') {
        const cmd = String(args.command || '');
        const skillMatch = cmd.match(/([^\s"'/]+)\/SKILL\.md/);
        if (skillMatch) {
          recordSkill({ name: skillMatch[1], mode: 'auto', path: skillMatch[0], toolIndex: tc.index });
        }
      }
    } else if (type === 'tool_execution_end') {
      const toolCallId = String(ev.toolCallId || '');
      const tc = toolCallById.get(toolCallId);
      const resultText = extractToolResultText(ev.result);
      const isError = Boolean(ev.isError);
      if (tc) {
        tc.resultText = resultText.slice(0, 4000);
        tc.isError = isError;
        if (typeof ev.durationMs === 'number') tc.durationMs = ev.durationMs;

        if (tc.toolName === 'bash') {
          bashCommands.push({
            index: tc.index,
            command: String(tc.args.command || ''),
            outputSnippet: resultText.slice(0, 600),
            isError,
            turnIndex: tc.turnIndex,
          });
        }
      }
    } else if (type === 'agent_end' && Array.isArray(ev.messages)) {
      for (let i = ev.messages.length - 1; i >= 0; i -= 1) {
        const m = ev.messages[i] as Record<string, unknown>;
        if (m && m.role === 'assistant') {
          const text = extractTextFromContent(m.content);
          if (text) {
            agentEndFinalText = text;
            break;
          }
        }
      }
    }
  }

  // Ensure any bash calls that timed out before tool_execution_end are still visible
  const recordedBashIndices = new Set(bashCommands.map((b) => b.index));
  for (const tc of toolCalls) {
    if (tc.toolName === 'bash' && !recordedBashIndices.has(tc.index)) {
      bashCommands.push({
        index: tc.index,
        command: String(tc.args.command || ''),
        outputSnippet: tc.resultText.slice(0, 600),
        isError: tc.isError,
        turnIndex: tc.turnIndex,
      });
    }
  }
  bashCommands.sort((a, b) => a.index - b.index);

  const firstBashIndex = toolCalls.findIndex((t) => t.toolName === 'bash');
  const firstFailingBashIndex = toolCalls.findIndex((t) => t.toolName === 'bash' && t.isError);
  const firstEditIndex = toolCalls.findIndex((t) => t.toolName === 'edit' || t.toolName === 'write');

  const finalOutput =
    agentEndFinalText ||
    (allAssistantTexts.length > 0 ? allAssistantTexts[allAssistantTexts.length - 1] : '');

  const skillCalls = [...new Set(skillInvocations.map((s) => s.name))];

  return {
    finalOutput,
    allAssistantTexts,
    toolCalls,
    bashCommands,
    filesRead: [...new Set(filesRead)],
    filesEdited: [...new Set(filesEdited)],
    skillCalls,
    skillInvocations,
    firstBashIndex,
    firstFailingBashIndex,
    firstEditIndex,
    turns: turns || currentTurn,
    tokenUsage,
    cost: Number(cost.toFixed(6)),
    model,
    provider,
    thinkingLevel,
    stopReason,
    parseErrors,
  };
}

export function parsePiEventsFile(filePath: string): ParsedPiTrajectory {
  if (!fs.existsSync(filePath)) {
    return parsePiEventsText('');
  }
  return parsePiEventsText(fs.readFileSync(filePath, 'utf8'));
}
