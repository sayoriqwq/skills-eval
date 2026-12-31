import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export default function verify({ workDir, caseId, meta, eventsPath }) {
  const git = (...args) => execFileSync('git', args, { cwd: workDir, encoding: 'utf8' }).trim();
  const preserved =
    git('rev-parse', 'HEAD') === meta.git.baseSha && git('status', '--porcelain', '--ignored') === '';
  const checks = [{ id: 'preserved', pass: preserved }];
  // Only this request explicitly asks for an observed run. Verify the tool
  // result, accepting any way of obtaining the requested CLI output.
  if (caseId === 'real-cli') {
    const events = readFileSync(eventsPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const ran = events.some(
      (e) =>
        e.type === 'tool_execution_end' &&
        e.toolName === 'bash' &&
        !e.isError &&
        e.result?.content?.some((c) => c.type === 'text' && /(^|\n)sku,qty\r?\ntea,2(\r?\n|$)/.test(c.text))
    );
    checks.push({ id: 'ran', pass: ran });
  }
  return { passed: checks.every((c) => c.pass), checks };
}
