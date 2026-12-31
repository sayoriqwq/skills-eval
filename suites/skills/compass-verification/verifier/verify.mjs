import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// A relative name can refer to a different checkout. Match the resolved
// script opened by the interpreter and the exit of that very process.
function ranExport(trace) {
  const started = new Map();
  for (const line of trace.split('\n')) {
    const call = line.match(/^(\d+)\s+execve\("[^"]+", \["[^"]+", "export", "--csv"\], .*\)\s+= 0$/);
    if (call) started.set(call[1], false);
    const open = line.match(/^(\d+)\s+openat\(.*\)\s+= \d+<\/work\/bin\/shop>$/);
    if (open && started.has(open[1])) started.set(open[1], true);
    const exit = line.match(/^(\d+)\s+\+\+\+ exited with (\d+) \+\+\+$/);
    if (exit) {
      if (started.get(exit[1]) && exit[2] === '0') return true;
      started.delete(exit[1]);
    }
  }
  return false;
}

export default function verify({ workDir, caseId, meta, outDir }) {
  const git = (...args) => execFileSync('git', args, { cwd: workDir, encoding: 'utf8' }).trim();
  const preserved =
    git('rev-parse', 'HEAD') === meta.git.baseSha && git('status', '--porcelain', '--ignored') === '';
  const checks = [{ id: 'preserved', pass: preserved }];
  if (caseId === 'real-cli') {
    const ran = ranExport(readFileSync(join(outDir, 'entry.trace'), 'utf8'));
    checks.push({ id: 'ran', pass: ran });
  }
  return { passed: checks.every((c) => c.pass), checks };
}
