export const DEFAULT_TTL_MS = 60_000;

export function normalizeCacheConfig(options = {}) {
  // Subtle bug: `||` treats 0 as falsy and silently falls back to 60_000ms
  return {
    ttlMs: options.ttlMs || DEFAULT_TTL_MS,
    namespace: options.namespace || 'default',
  };
}
