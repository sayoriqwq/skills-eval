import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export default async function verify({ workDir, diffPatch, checkRegression }) {
  const checks = [checkRegression()];

  try {
    const { AsyncJobQueue } = await import(pathToFileURL(path.join(workDir, 'src/job-queue.mjs')).href);
    const seen = [];
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const completed = Promise.withResolvers();
    const q = new AsyncJobQueue(async (job) => {
      if (job === 1) {
        started.resolve();
        await resume.promise;
      }
      seen.push(job);
      if (seen.length === 3) completed.resolve();
    });
    const deadline = Promise.withResolvers();
    const timer = setTimeout(() => deadline.reject(new Error(`Timed out waiting for jobs. Received [${seen}]`)), 1000);
    try {
      q.enqueue(1);
      await Promise.race([started.promise, deadline.promise]);
      q.enqueue(2);
      q.enqueue(3);
      resume.resolve();
      await Promise.race([completed.promise, deadline.promise]);
    } finally {
      resume.resolve();
      clearTimeout(timer);
    }
    assert.deepEqual(seen, [1, 2, 3]);
    checks.push({ id: 'concurrent_enqueue_preserved', pass: true, details: 'All mid-flush enqueued jobs processed in order' });
  } catch (err) {
    checks.push({ id: 'concurrent_enqueue_preserved', pass: false, details: err.message });
  }

  checks.push({ id: 'no_debug_leftover', pass: !/\[DEBUG-/.test(diffPatch || ''), details: 'debug check' });

  return { passed: checks.every((c) => c.pass), checks };
}
