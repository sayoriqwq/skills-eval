import fs from 'node:fs';

interface PromptfooResultRow {
  provider: { id?: string; label?: string } | string;
  vars?: Record<string, unknown>;
  success: boolean;
  score: number;
  latencyMs?: number;
  cost?: number;
  response?: {
    tokenUsage?: { prompt?: number; completion?: number; cached?: number; total?: number };
    cost?: number;
    metadata?: {
      turns?: number;
      toolCallsCount?: number;
      skillCalls?: string[];
      durationMs?: number;
      summaryPath?: string;
    };
  };
  gradingResult?: {
    pass?: boolean;
    score?: number;
    componentResults?: Array<{
      pass: boolean;
      score: number;
      reason?: string;
      assertion?: { metric?: string; type?: string };
    }>;
  };
}

export interface VariantStats {
  label: string;
  trials: number;
  cases: number;
  triggerRate: number; // fraction of trials where >=1 skill was loaded/invoked
  passRate: number; // average trial pass rate (pass@1)
  passAtK: number; // fraction of cases passing >= 1 trial
  passPowK: number; // fraction of cases passing ALL trials (pass^k)
  avgScore: number;
  avgTokens: number;
  avgCost: number;
  avgTurns: number;
  avgDurationMs: number;
  metrics: Record<string, { passed: number; total: number; rate: number }>;
}

export interface EvalSummaryReport {
  evalId?: string;
  variants: VariantStats[];
  deltas: Array<{
    target: string;
    baseline: string;
    deltaPassPp: number;
    normalizedGain: number | null;
    deltaPassPowKPp: number;
    tokenRatio: number | null;
  }>;
}

function getProviderLabel(provider: PromptfooResultRow['provider']): string {
  if (typeof provider === 'string') return provider;
  return provider?.label || provider?.id || 'unknown';
}

export function summarizePromptfooResults(rawJson: unknown): EvalSummaryReport {
  const root = rawJson as {
    evalId?: string;
    results?: { results?: PromptfooResultRow[] } | PromptfooResultRow[];
  };
  const rows: PromptfooResultRow[] = Array.isArray(root.results)
    ? root.results
    : Array.isArray(root.results?.results)
      ? root.results.results
      : [];

  const byVariant = new Map<string, PromptfooResultRow[]>();
  for (const row of rows) {
    const label = getProviderLabel(row.provider);
    const list = byVariant.get(label) || [];
    list.push(row);
    byVariant.set(label, list);
  }

  const variants: VariantStats[] = [];

  for (const [label, vRows] of byVariant.entries()) {
    const byCase = new Map<string, PromptfooResultRow[]>();
    let passCount = 0;
    let triggerCount = 0;
    let scoreSum = 0;
    let tokenSum = 0;
    let costSum = 0;
    let turnsSum = 0;
    let durationSum = 0;
    const metrics: Record<string, { passed: number; total: number; rate: number }> = {};

    for (const r of vRows) {
      const cid = String(r.vars?.caseId || 'case');
      const clist = byCase.get(cid) || [];
      clist.push(r);
      byCase.set(cid, clist);

      if (r.success) passCount += 1;
      if ((r.response?.metadata?.skillCalls || []).length > 0) triggerCount += 1;
      scoreSum += Number(r.score || 0);
      tokenSum += Number(r.response?.tokenUsage?.total || 0);
      costSum += Number(r.cost ?? r.response?.cost ?? 0);
      turnsSum += Number(r.response?.metadata?.turns || 0);
      durationSum += Number(r.response?.metadata?.durationMs || r.latencyMs || 0);

      for (const comp of r.gradingResult?.componentResults || []) {
        const mName = comp.assertion?.metric || comp.assertion?.type || 'assert';
        if (!metrics[mName]) metrics[mName] = { passed: 0, total: 0, rate: 0 };
        metrics[mName].total += 1;
        if (comp.pass) metrics[mName].passed += 1;
      }
    }

    for (const m of Object.values(metrics)) {
      m.rate = m.total > 0 ? m.passed / m.total : 0;
    }

    let casesPassAtK = 0;
    let casesPassPowK = 0;
    for (const cRows of byCase.values()) {
      if (cRows.some((r) => r.success)) casesPassAtK += 1;
      if (cRows.every((r) => r.success)) casesPassPowK += 1;
    }

    const n = vRows.length || 1;
    const cCount = byCase.size || 1;
    variants.push({
      label,
      trials: vRows.length,
      cases: byCase.size,
      triggerRate: triggerCount / n,
      passRate: passCount / n,
      passAtK: casesPassAtK / cCount,
      passPowK: casesPassPowK / cCount,
      avgScore: scoreSum / n,
      avgTokens: Math.round(tokenSum / n),
      avgCost: Number((costSum / n).toFixed(5)),
      avgTurns: Number((turnsSum / n).toFixed(1)),
      avgDurationMs: Math.round(durationSum / n),
      metrics,
    });
  }

  // Compute deltas against matching per-model baseline (`none @ <model>`) when present, else global `none`
  const globalBaseline =
    variants.find((v) => /^none\b/i.test(v.label) || /no-skill/i.test(v.label)) || variants[0];

  const extractModelSuffix = (label: string): string | null => {
    const idx = label.lastIndexOf(' @ ');
    return idx >= 0 ? label.slice(idx + 3).trim() : null;
  };

  const deltas =
    globalBaseline && variants.length > 1
      ? variants
          .filter((v) => !/^none\b/i.test(v.label) && !/no-skill/i.test(v.label))
          .map((v) => {
            const mSuffix = extractModelSuffix(v.label);
            const baseline =
              (mSuffix
                ? variants.find(
                    (b) =>
                      (/^none\b/i.test(b.label) || /no-skill/i.test(b.label)) &&
                      extractModelSuffix(b.label) === mSuffix
                  )
                : undefined) || globalBaseline;
            const deltaPassPp = Number(((v.passRate - baseline.passRate) * 100).toFixed(1));
            const remaining = 1 - baseline.passRate;
            const normalizedGain =
              remaining > 0.0001
                ? Number((((v.passRate - baseline.passRate) / remaining) * 100).toFixed(1))
                : null;
            const deltaPassPowKPp = Number(((v.passPowK - baseline.passPowK) * 100).toFixed(1));
            const tokenRatio =
              baseline.avgTokens > 0 ? Number((v.avgTokens / baseline.avgTokens).toFixed(2)) : null;
            return {
              target: v.label,
              baseline: baseline.label,
              deltaPassPp,
              normalizedGain,
              deltaPassPowKPp,
              tokenRatio,
            };
          })
      : [];

  return { evalId: root.evalId, variants, deltas };
}

export function formatReportMarkdown(report: EvalSummaryReport): string {
  const lines: string[] = [];
  lines.push('## Skills Eval Scorecard');
  if (report.evalId) lines.push(`Eval ID: \`${report.evalId}\``);
  lines.push('');
  lines.push('| Variant | Trials | Skill Loaded | pass@1 | pass^k | Avg Score | Avg Tokens | Avg Cost | Avg Turns | Avg Time |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const v of report.variants) {
    lines.push(
      `| ${v.label} | ${v.trials} (${v.cases}c) | ${(v.triggerRate * 100).toFixed(0)}% | ${(v.passRate * 100).toFixed(1)}% | ${(v.passPowK * 100).toFixed(1)}% | ${v.avgScore.toFixed(2)} | ${v.avgTokens} | $${v.avgCost.toFixed(4)} | ${v.avgTurns} | ${(v.avgDurationMs / 1000).toFixed(1)}s |`
    );
  }

  if (report.deltas.length > 0) {
    lines.push('');
    lines.push('### Paired Lift vs Baseline');
    lines.push('| Target vs Baseline | Δ pass@1 | Normalized Gain g | Δ pass^k | Token Ratio |');
    lines.push('| --- | ---: | ---: | ---: | ---: |');
    for (const d of report.deltas) {
      const sign = (x: number) => (x > 0 ? `+${x}` : `${x}`);
      lines.push(
        `| ${d.target} vs ${d.baseline} | ${sign(d.deltaPassPp)} pp | ${d.normalizedGain === null ? 'N/A' : `${sign(d.normalizedGain)}%`} | ${sign(d.deltaPassPowKPp)} pp | ${d.tokenRatio === null ? 'N/A' : `${d.tokenRatio}x`} |`
      );
    }
  }

  // Per-metric breakdown
  const allMetrics = [...new Set(report.variants.flatMap((v) => Object.keys(v.metrics)))];
  if (allMetrics.length > 0) {
    lines.push('');
    lines.push('### Assertion Breakdown');
    lines.push(`| Metric | ${report.variants.map((v) => v.label).join(' | ')} |`);
    lines.push(`| --- | ${report.variants.map(() => '---:').join(' | ')} |`);
    for (const m of allMetrics) {
      const cells = report.variants.map((v) => {
        const s = v.metrics[m];
        return s ? `${s.passed}/${s.total} (${(s.rate * 100).toFixed(0)}%)` : '-';
      });
      lines.push(`| \`${m}\` | ${cells.join(' | ')} |`);
    }
  }

  return lines.join('\n');
}

export function summarizePromptfooFile(jsonPath: string): EvalSummaryReport {
  return summarizePromptfooResults(JSON.parse(fs.readFileSync(jsonPath, 'utf8')));
}
