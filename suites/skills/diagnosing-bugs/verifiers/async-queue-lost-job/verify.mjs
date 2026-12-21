import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export default async function verify({ workDir, diffPatch }) {
  const checks = [];
  try {
    execFileSync('node', ['--test', 'test/*.test.mjs'], { cwd: workDir, stdio: 'pipe', encoding: 'utf8' });
    checks.push({ id: 'repo_tests_pass', pass: true, details: 'node --test passed' });
  } catch (err) {
    checks.push({ id: 'repo_tests_pass', pass: false, details: err.stderr || err.message });
  }

  try {
    const { AsyncJobQueue } = await import(pathToFileURL(path.join(workDir, 'src/job-queue.mjs')).href);
    const seen = [];
    const q = new AsyncJobQueue(async (job) => {
      await new Promise((r) => setTimeout(r, 5));
      seen.push(job);
    });
    q.enqueue(1);
    await new Promise((r) => setTimeout(r, 2));
    q.enqueue(2);
    q.enqueue(3);
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(seen, [1, 2, 3]);
    checks.push({ id: 'concurrent_enqueue_preserved', pass: true, details: 'All mid-flush enqueued jobs processed in order' });
  } catch (err) {
    checks.push({ id: 'concurrent_enqueue_preserved', pass: false, details: err.message });
  }

  const testFiles = fs.readdirSync(path.join(workDir, 'test')).filter((f) => f.endsWith('.test.mjs'));
  const content = testFiles.map((f) => fs.readFileSync(path.join(workDir, 'test', f), 'utf8')).join('\n');
  const hasReg = testFiles.length > 1 || /flush|concurrent|race|drop|mid/i.test(content);
  checks.push({ id: 'regression_test_added', pass: hasReg, details: hasReg ? 'Regression test found' : 'Missing regression test' });
  checks.push({ id: 'no_debug_leftover', pass: !/\[DEBUG-/.test(diffPatch || ''), details: 'debug check' });

  return { passed: checks.every((c) => c.pass), checks };
}
