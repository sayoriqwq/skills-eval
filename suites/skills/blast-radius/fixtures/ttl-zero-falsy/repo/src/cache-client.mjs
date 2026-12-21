import { normalizeCacheConfig } from './config-loader.mjs';

export function createCacheClient(options = {}) {
  const cfg = normalizeCacheConfig(options);
  const store = new Map();

  return {
    ttlMs: cfg.ttlMs,
    set(key, value, now = Date.now()) {
      if (cfg.ttlMs <= 0) return; // ttlMs === 0 disables caching
      store.set(key, { value, expiresAt: now + cfg.ttlMs });
    },
    get(key, now = Date.now()) {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (now >= entry.expiresAt) {
        store.delete(key);
        return undefined;
      }
      return entry.value;
    },
  };
}
