export const DEFAULT_TTL_MS = 60_000;

export function normalizeCacheConfig(options = {}) {
  return {
    ttlMs: options.ttlMs ?? DEFAULT_TTL_MS,
    namespace: options.namespace || 'default',
  };
}
