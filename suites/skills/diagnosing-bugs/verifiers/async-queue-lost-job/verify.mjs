import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export default async function verify({ workDir, diffPatch, checkRegression }) {
  const checks = [checkRegression()];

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

  checks.push({ id: 'no_debug_leftover', pass: !/\[DEBUG-/.test(diffPatch || ''), details: 'debug check' });

  return { passed: checks.every((c) => c.pass), checks };
}
