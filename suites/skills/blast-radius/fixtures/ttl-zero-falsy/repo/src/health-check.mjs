import { createCacheClient } from './cache-client.mjs';

/**
 * Health check probes explicitly pass ttlMs: 0 so stale "ok" results are never cached
 * when the downstream database goes down.
 */
export function createLiveHealthChecker(probeFn) {
  const cache = createCacheClient({ namespace: 'health', ttlMs: 0 });
  return async function checkHealth() {
    const cached = cache.get('db');
    if (cached !== undefined) return cached;
    const status = await probeFn();
    cache.set('db', status);
    return status;
  };
}
