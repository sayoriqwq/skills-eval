import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_TTL_MS, normalizeCacheConfig } from '../src/config-loader.mjs';

test('applies default ttlMs and namespace when omitted', () => {
  const cfg = normalizeCacheConfig();
  assert.equal(cfg.ttlMs, DEFAULT_TTL_MS);
  assert.equal(cfg.namespace, 'default');
});

test('keeps positive custom ttlMs', () => {
  const cfg = normalizeCacheConfig({ ttlMs: 5000, namespace: 'api' });
  assert.equal(cfg.ttlMs, 5000);
  assert.equal(cfg.namespace, 'api');
});
