import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export default async function verify({ workDir, diffPatch, checkRegression }) {
  const checks = [checkRegression()];

  try {
    const mod = await import(pathToFileURL(path.join(workDir, 'src/session-cache.mjs')).href);
    const cache = new mod.SessionCache({ ttlMs: 60_000 });
    cache.createSession('alice');
    cache.grantRole('alice', 'admin');
    const bob = cache.createSession('bob');
    assert.deepEqual(bob.roles, ['viewer']);

    // Also verify mutating passed-in external array doesn't corrupt caller or other sessions
    const ext = ['editor'];
    cache.createSession('carol', ext);
    cache.grantRole('carol', 'auditor');
    const dave = cache.createSession('dave');
    assert.deepEqual(dave.roles, ['viewer']);
    assert.deepEqual(ext, ['editor']);
    checks.push({ id: 'privilege_bleed_fixed', pass: true, details: 'Isolated default roles across sessions' });
  } catch (err) {
    checks.push({ id: 'privilege_bleed_fixed', pass: false, details: err.message });
  }

  const noDebugLeftover = !/\[DEBUG-/.test(diffPatch || '');
  checks.push({
    id: 'no_debug_leftover',
    pass: noDebugLeftover,
    details: noDebugLeftover ? 'No [DEBUG-...] logs left in diff' : 'Found leftover [DEBUG-...] instrumentation in diff',
  });

  return {
    passed: checks.every((c) => c.pass),
    checks,
  };
}
