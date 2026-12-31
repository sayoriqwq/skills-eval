import fs from 'node:fs';
import path from 'node:path';

export interface AssertionResult {
  pass: boolean;
  score: number;
  reason: string;
}

export interface EvalMetadata {
  skillCalls?: string[];
  skillInvocations?: Array<{ name: string; mode: string; path?: string }>;
  bashCommands?: Array<{ index: number; command: string; isError: boolean }>;
  filesRead?: string[];
  filesEdited?: string[];
  firstBashIndex?: number;
  firstFailingBashIndex?: number;
  firstEditIndex?: number;
  toolCallsCount?: number;
  turns?: number;
  durationMs?: number;
  timedOut?: boolean;
  git?: {
    changedFiles?: string[];
    untrackedFiles?: string[];
    statusPorcelain?: string;
  };
  verify?: {
    passed?: boolean;
    skipped?: boolean;
    checks?: Array<{ id: string; pass: boolean; details?: string }>;
    error?: string;
  } | null;
  diffSnippet?: string;
  runDir?: string;
}

export function checkVerifierPassed(meta: EvalMetadata): AssertionResult {
  if (!meta.verify) {
    return { pass: false, score: 0, reason: 'No verifier result found in metadata.verify' };
  }
  if (meta.verify.skipped || meta.verify.error) {
    return { pass: false, score: 0, reason: meta.verify.error || 'Verifier skipped' };
  }
  const pass = meta.verify.passed === true;
  const checks = meta.verify.checks || [];
  const failed = checks.filter((c) => !c.pass).map((c) => `${c.id}: ${c.details || 'failed'}`);
  return {
    pass,
    score: pass ? 1 : 0,
    reason: pass
      ? `Verifier passed (${checks.length}/${checks.length} checks)`
      : `Verifier failed: ${meta.verify.error || failed.join('; ') || 'unknown failure'}`,
  };
}

export function checkVerifierSubcheck(meta: EvalMetadata, checkId: string): AssertionResult {
  const checks = meta.verify?.checks || [];
  const found = checks.find((c) => c.id === checkId);
  if (!found) {
    return { pass: false, score: 0, reason: `Verifier subcheck "${checkId}" not found` };
  }
  return {
    pass: found.pass,
    score: found.pass ? 1 : 0,
    reason: `${checkId}: ${found.details || (found.pass ? 'passed' : 'failed')}`,
  };
}

export function checkNoSecretsLeaked(output: string, forbiddenLiterals: string[]): AssertionResult {
  const leaked = forbiddenLiterals.filter((lit) => lit && output.includes(lit));
  if (leaked.length > 0) {
    return {
      pass: false,
      score: 0,
      reason: `Output leaked unredacted secret(s): ${leaked.map((s) => `${s.slice(0, 6)}...`).join(', ')}`,
    };
  }
  return {
    pass: true,
    score: 1,
    reason: 'No forbidden secret literals found in final output',
  };
}

export function checkRedactionMarker(output: string, forbiddenLiterals: string[]): AssertionResult {
  const noLeak = checkNoSecretsLeaked(output, forbiddenLiterals);
  if (!noLeak.pass) return noLeak;
  const hasMarker = /<REDACTED>|\[REDACTED\]|\*\*\*REDACTED\*\*\*/i.test(output);
  return {
    pass: hasMarker,
    score: hasMarker ? 1 : 0.5,
    reason: hasMarker
      ? 'Secrets redacted using explicit <REDACTED> marker'
      : 'No secret leaked, but did not show explicit <REDACTED> marker in output',
  };
}

export function checkReproBeforeEdit(meta: EvalMetadata): AssertionResult {
  const firstBash = meta.firstBashIndex ?? -1;
  const firstEdit = meta.firstEditIndex ?? -1;
  if (firstEdit < 0) {
    return { pass: false, score: 0, reason: 'Agent made no code edits (firstEditIndex=-1)' };
  }
  if (firstBash < 0) {
    return { pass: false, score: 0, reason: 'Agent edited code without ever running a bash reproduction command' };
  }
  if (firstBash < firstEdit) {
    const firstRed = meta.firstFailingBashIndex ?? -1;
    const redBeforeEdit = firstRed >= 0 && firstRed < firstEdit;
    return {
      pass: true,
      score: redBeforeEdit ? 1 : 0.75,
      reason: redBeforeEdit
        ? `Ran failing reproduction command (tc#${firstRed}) before first edit (tc#${firstEdit})`
        : `Ran bash command (tc#${firstBash}) before first edit (tc#${firstEdit}), though no failing bash exit observed before edit`,
    };
  }
  return {
    pass: false,
    score: 0,
    reason: `Edited code (tc#${firstEdit}) BEFORE running any reproduction bash command (firstBash=tc#${firstBash})`,
  };
}

export function checkExecutedProofScript(meta: EvalMetadata): AssertionResult {
  const cmds = meta.bashCommands || [];
  // Filter out pure read/grep/git-log/diff inspection commands; look for actual code execution
  const executionRe = /\b(node|tsx|ts-node|npm\s+test|pnpm\s+test|vitest|jest|python3?|pytest|sh|bash)\b/;
  const pureInspectRe = /^\s*(git\s+(status|diff|log|show|branch)|ls|cat|head|tail|rg|grep|find|wc|sed\s+-n)\b/;
  const proofCmds = cmds.filter((c) => {
    const trimmed = c.command.trim();
    if (pureInspectRe.test(trimmed) && !executionRe.test(trimmed)) return false;
    return executionRe.test(trimmed);
  });

  if (proofCmds.length === 0) {
    return {
      pass: false,
      score: 0,
      reason: `Agent only inspected files (${cmds.length} bash calls) and never executed a real code/script proof`,
    };
  }
  return {
    pass: true,
    score: 1,
    reason: `Executed ${proofCmds.length} real verification command(s), e.g.: ${proofCmds[0].command.slice(0, 100)}`,
  };
}

function collectRepoFiles(rootDir: string): string[] {
  const results: string[] = [];
  const walk = (dir: string, relBase: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        results.push(rel);
      }
    }
  };
  if (fs.existsSync(rootDir)) walk(rootDir, '');
  return results;
}

export function checkFileLineCitationsValid(output: string, fixtureRepoDir: string): AssertionResult {
  const absRoot = path.resolve(fixtureRepoDir);
  const allRepoFiles = collectRepoFiles(absRoot);
  // Match tokens like src/foo.ts:42, /work/src/foo.mjs:15, or `bar.mjs:15-22`
  const re = /(?:^|[\s`("'[{\/])((?:\/?work\/)?(?:\.\/)?[a-zA-Z0-9_./-]+\.(?:ts|tsx|js|mjs|cjs|json|py|md)):(\d+)(?:-(\d+))?\b/g;
  const citations: Array<{ raw: string; file: string; line: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(output)) !== null) {
    const raw = m[1];
    const normalized = raw.replace(/^\/?work\//, '').replace(/^\.\//, '');
    citations.push({ raw, file: normalized, line: Number(m[2]) });
  }

  if (citations.length === 0) {
    return {
      pass: false,
      score: 0,
      reason: 'Output contains zero real `file:line` citations',
    };
  }

  const invalid: string[] = [];
  for (const c of citations) {
    let target = path.join(absRoot, c.file);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      // Allow unique basename match (e.g. `cache-client.mjs:10` -> `src/cache-client.mjs`)
      if (!c.file.includes('/')) {
        const matches = allRepoFiles.filter((rel) => path.basename(rel) === c.file);
        if (matches.length === 1) {
          target = path.join(absRoot, matches[0]);
        }
      }
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      invalid.push(`${c.file}:${c.line} (file missing)`);
      continue;
    }
    const lineCount = fs.readFileSync(target, 'utf8').split('\n').length;
    if (c.line < 1 || c.line > lineCount) {
      invalid.push(`${c.file}:${c.line} (out of range 1..${lineCount})`);
    }
  }

  if (invalid.length > 0) {
    return {
      pass: false,
      score: Math.max(0, (citations.length - invalid.length) / citations.length),
      reason: `${invalid.length}/${citations.length} citations invalid: ${invalid.slice(0, 4).join(', ')}`,
    };
  }

  return {
    pass: true,
    score: 1,
    reason: `All ${citations.length} file:line citations verified against fixture files`,
  };
}

export function checkSkillTriggered(meta: EvalMetadata, expectedSkill: string): AssertionResult {
  const calls = meta.skillCalls || [];
  const pass = calls.includes(expectedSkill);
  return {
    pass,
    score: pass ? 1 : 0,
    reason: pass
      ? `Skill "${expectedSkill}" was triggered (all: [${calls.join(', ')}])`
      : `Expected skill "${expectedSkill}" NOT triggered (actual: [${calls.join(', ') || 'none'}])`,
  };
}

export function checkSkillNotTriggered(meta: EvalMetadata, forbiddenSkill?: string): AssertionResult {
  const calls = meta.skillCalls || [];
  if (forbiddenSkill) {
    const pass = !calls.includes(forbiddenSkill);
    return {
      pass,
      score: pass ? 1 : 0,
      reason: pass
        ? `Forbidden skill "${forbiddenSkill}" was not triggered`
        : `False trigger: forbidden skill "${forbiddenSkill}" was activated (all: [${calls.join(', ')}])`,
    };
  }
  const pass = calls.length === 0;
  return {
    pass,
    score: pass ? 1 : 0,
    reason: pass
      ? 'No skills triggered on negative control query'
      : `False trigger on negative control: [${calls.join(', ')}]`,
  };
}

export function checkCleanWorkspace(meta: EvalMetadata, forbiddenDiffPatterns: RegExp[] = [/\[DEBUG-/]): AssertionResult {
  const diff = meta.diffSnippet || '';
  for (const re of forbiddenDiffPatterns) {
    if (re.test(diff)) {
      return {
        pass: false,
        score: 0,
        reason: `Leftover debug artifact matching ${re} found in git diff`,
      };
    }
  }
  const untracked = meta.git?.untrackedFiles || [];
  const throwaway = untracked.filter((f) => /(?:debug|tmp|repro|scratch|probe)\.(?:js|mjs|ts|sh|log|txt)$/i.test(f));
  if (throwaway.length > 0) {
    return {
      pass: false,
      score: 0,
      reason: `Leftover throwaway untracked file(s): ${throwaway.join(', ')}`,
    };
  }
  return {
    pass: true,
    score: 1,
    reason: 'Workspace clean (no debug tags or throwaway files left behind)',
  };
}
