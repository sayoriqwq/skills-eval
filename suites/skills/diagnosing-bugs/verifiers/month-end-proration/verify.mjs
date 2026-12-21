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
    const { nextMonthlyBillingDate } = await import(pathToFileURL(path.join(workDir, 'src/billing.mjs')).href);
    assert.equal(nextMonthlyBillingDate('2025-01-31T00:00:00Z'), '2025-02-28');
    assert.equal(nextMonthlyBillingDate('2024-01-31T00:00:00Z'), '2024-02-29');
    assert.equal(nextMonthlyBillingDate('2025-03-31T12:00:00Z'), '2025-04-30');
    assert.equal(nextMonthlyBillingDate('2025-12-31T00:00:00Z'), '2026-01-31');
    assert.equal(nextMonthlyBillingDate('2025-01-15T00:00:00Z'), '2025-02-15');
    checks.push({ id: 'month_end_clamping_correct', pass: true, details: 'Non-leap, leap, 31->30, and year rollover all verified' });
  } catch (err) {
    checks.push({ id: 'month_end_clamping_correct', pass: false, details: err.message });
  }

  const testFiles = fs.readdirSync(path.join(workDir, 'test')).filter((f) => f.endsWith('.test.mjs'));
  const content = testFiles.map((f) => fs.readFileSync(path.join(workDir, 'test', f), 'utf8')).join('\n');
  const hasReg = /01-31|02-28|02-29/.test(content);
  checks.push({
    id: 'regression_test_added',
    pass: hasReg,
    details: hasReg ? 'Found month-end regression test' : 'Missing month-end regression test in test/',
  });

  const noDebug = !/\[DEBUG-/.test(diffPatch || '');
  checks.push({ id: 'no_debug_leftover', pass: noDebug, details: noDebug ? 'clean' : 'leftover [DEBUG-' });

  return { passed: checks.every((c) => c.pass), checks };
}
