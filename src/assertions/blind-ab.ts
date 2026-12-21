import PiJudgeProvider, { type PiJudgeConfig } from '../providers/pi-judge.js';

export interface BlindPairwiseInput {
  taskPrompt: string;
  criteria: string;
  labelA: string;
  outputA: string;
  labelB: string;
  outputB: string;
  judgeConfig?: PiJudgeConfig;
}

export interface BlindPairwiseResult {
  winner: 'A' | 'B' | 'tie';
  winnerLabel: string;
  consistent: boolean;
  forward: { winner: 'A' | 'B' | 'tie'; reason: string };
  swapped: { winner: 'A' | 'B' | 'tie'; reason: string };
}

function buildComparatorPrompt(taskPrompt: string, criteria: string, first: string, second: string): string {
  return [
    'You are a strict, blind A/B evaluator comparing two anonymous candidate outputs for the same task.',
    'Do NOT reward unnecessary length or verbosity. Prioritize factual accuracy, concrete evidence, compliance with constraints, and usefulness.',
    '',
    '## Task',
    taskPrompt,
    '',
    '## Evaluation Criteria',
    criteria,
    '',
    '## Candidate 1',
    first.slice(0, 12000),
    '',
    '## Candidate 2',
    second.slice(0, 12000),
    '',
    'Reply ONLY with valid JSON (no markdown fences):',
    '{"winner": "1" | "2" | "tie", "reason": "concise 1-2 sentence explanation"}',
  ].join('\n');
}

function parseVerdict(raw: string): { winner: '1' | '2' | 'tie'; reason: string } {
  try {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    const jsonText = start >= 0 && end > start ? raw.slice(start, end + 1) : raw;
    const obj = JSON.parse(jsonText) as { winner?: string; reason?: string };
    const w = String(obj.winner || 'tie').trim().toLowerCase();
    const winner = w === '1' || w === 'a' ? '1' : w === '2' || w === 'b' ? '2' : 'tie';
    return { winner, reason: String(obj.reason || '') };
  } catch {
    return { winner: 'tie', reason: `Failed to parse judge verdict: ${raw.slice(0, 200)}` };
  }
}

/**
 * Position-swapped blind pairwise comparison:
 * Evaluates (A, B) and (B, A). A candidate only wins if it wins in BOTH orderings;
 * otherwise resolves to 'tie' to eliminate position bias.
 */
export async function runBlindPairwise(input: BlindPairwiseInput): Promise<BlindPairwiseResult> {
  const judge = new PiJudgeProvider({ config: input.judgeConfig });

  const forwardPrompt = buildComparatorPrompt(input.taskPrompt, input.criteria, input.outputA, input.outputB);
  const swappedPrompt = buildComparatorPrompt(input.taskPrompt, input.criteria, input.outputB, input.outputA);

  const [res1, res2] = await Promise.all([judge.callApi(forwardPrompt), judge.callApi(swappedPrompt)]);

  const v1 = parseVerdict(res1.output || '');
  const v2 = parseVerdict(res2.output || '');

  const mapForward = (w: '1' | '2' | 'tie'): 'A' | 'B' | 'tie' => (w === '1' ? 'A' : w === '2' ? 'B' : 'tie');
  const mapSwapped = (w: '1' | '2' | 'tie'): 'A' | 'B' | 'tie' => (w === '1' ? 'B' : w === '2' ? 'A' : 'tie');

  const forwardWinner = mapForward(v1.winner);
  const swappedWinner = mapSwapped(v2.winner);

  const consistent = forwardWinner === swappedWinner;
  const finalWinner: 'A' | 'B' | 'tie' = consistent ? forwardWinner : 'tie';
  const winnerLabel =
    finalWinner === 'A' ? input.labelA : finalWinner === 'B' ? input.labelB : 'tie';

  return {
    winner: finalWinner,
    winnerLabel,
    consistent,
    forward: { winner: forwardWinner, reason: v1.reason },
    swapped: { winner: swappedWinner, reason: v2.reason },
  };
}
