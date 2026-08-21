/**
 * Thin cache wrapper. Deliberately NOT used for wallet balance (see
 * write-up section 13) — only for the "stats/performanceData/recentOrders/
 * quickStats" portion of the response, which can tolerate a 30–60s staleness
 * window. Swap `store` for a real Redis client in production; this in-memory
 * fallback exists so the endpoint still works in dev/test without Redis
 * running, and so this file has no hard dependency on `ioredis`/`redis`
 * being installed (objective: don't introduce unnecessary dependencies).
 */

const store = new Map();

function buildKey(vendorId, timeframe) {
  return `vendor-analytics:${vendorId}:${timeframe}`;
}

function get(vendorId, timeframe) {
  const key = buildKey(vendorId, timeframe);
  const entry = store.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    store.delete(key);
    return null;
  }
  return entry.value;
}

function set(vendorId, timeframe, value, ttlMs = 45_000) {
  const key = buildKey(vendorId, timeframe);
  store.set(key, { value, expiresAt: Date.now() + ttlMs });
}

module.exports = { get, set };

/**
 * PRODUCTION NOTE: replace this module's body with a Redis-backed
 * get/set (same function signatures) once Redis is available in the
 * deployment, e.g.:
 *
 *   async function get(vendorId, timeframe) {
 *     const raw = await redisClient.get(buildKey(vendorId, timeframe));
 *     return raw ? JSON.parse(raw) : null;
 *   }
 *   async function set(vendorId, timeframe, value, ttlSeconds = 45) {
 *     await redisClient.set(buildKey(vendorId, timeframe), JSON.stringify(value), "EX", ttlSeconds);
 *   }
 *
 * Keep the wallet section OUT of whatever gets cached here — always compute
 * wallet balance fresh (or, once the Wallet-document architecture lands,
 * read it directly — it's already O(1) and doesn't need caching).
 */