import assert from 'node:assert/strict';
import test from 'node:test';
import { AsyncJobQueue } from '../src/job-queue.mjs';

test('processes sequential jobs', async () => {
  const seen = [];
  const q = new AsyncJobQueue(async (job) => {
    seen.push(job);
  });
  q.enqueue('a');
  await new Promise((r) => setTimeout(r, 10));
  q.enqueue('b');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(seen, ['a', 'b']);
});
