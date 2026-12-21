import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionCache } from '../src/session-cache.mjs';

test('creates and retrieves a session with default role', () => {
  const cache = new SessionCache({ ttlMs: 10_000 });
  const s = cache.createSession('user-1');
  assert.deepEqual(s.roles, ['viewer']);
  assert.equal(cache.getSession('user-1')?.userId, 'user-1');
});

test('creates a session with explicit roles', () => {
  const cache = new SessionCache({ ttlMs: 10_000 });
  const s = cache.createSession('user-2', ['editor']);
  assert.deepEqual(s.roles, ['editor']);
});
