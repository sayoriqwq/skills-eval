import assert from 'node:assert/strict';
import test from 'node:test';
import { nextMonthlyBillingDate } from '../src/billing.mjs';

test('advances mid-month billing date by one month', () => {
  assert.equal(nextMonthlyBillingDate('2025-01-15T00:00:00Z'), '2025-02-15');
  assert.equal(nextMonthlyBillingDate('2025-12-10T00:00:00Z'), '2026-01-10');
});
