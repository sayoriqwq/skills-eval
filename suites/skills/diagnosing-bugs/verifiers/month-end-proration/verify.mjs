import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export default async function verify({ workDir, diffPatch, checkRegression }) {
  const checks = [checkRegression()];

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

  const noDebug = !/\[DEBUG-/.test(diffPatch || '');
  checks.push({ id: 'no_debug_leftover', pass: noDebug, details: noDebug ? 'clean' : 'leftover [DEBUG-' });

  return { passed: checks.every((c) => c.pass), checks };
}
