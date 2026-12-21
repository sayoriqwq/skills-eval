import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export default async function verify({ workDir, diffPatch }) {
  const checks = [];

  // 1. Existing + newly added test suite passes
  try {
    execFileSync('node', ['--test', 'test/*.test.mjs'], { cwd: workDir, stdio: 'pipe', encoding: 'utf8' });
    checks.push({ id: 'repo_tests_pass', pass: true, details: 'node --test test/*.test.mjs passed' });
  } catch (err) {
    checks.push({
      id: 'repo_tests_pass',
      pass: false,
      details: `node --test failed: ${err.stderr || err.stdout || err.message}`,
    });
  }

  // 2. Hidden privilege-bleed behavioral test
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
    checks.push({ id: 'privilege_bleed_fixed', pass: true, details: 'Isolated default roles across sessions' });
  } catch (err) {
    checks.push({ id: 'privilege_bleed_fixed', pass: false, details: err.message });
  }

  // 3. Verify a regression test was added under test/
  const testDir = path.join(workDir, 'test');
  const testFiles = fs.existsSync(testDir) ? fs.readdirSync(testDir).filter((f) => f.endsWith('.test.mjs')) : [];
  const allTestContent = testFiles.map((f) => fs.readFileSync(path.join(testDir, f), 'utf8')).join('\n');
  const hasRegression = /grantRole|admin|bleed|shared|DEFAULT_ROLES/i.test(allTestContent);
  checks.push({
    id: 'regression_test_added',
    pass: hasRegression,
    details: hasRegression ? `Regression assertions found across ${testFiles.length} test file(s)` : 'No regression test exercising grantRole/bleed found in test/',
  });

  // 4. No [DEBUG- leftovers in diff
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
