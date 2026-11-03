/**
 * Thin cache wrapper. Deliberately NOT used for wallet balance (see
 * write-up section 13) — only for the order statistics portion of the
 * analytics response, which can tolerate a 30–60s staleness window. Swap
 * `store` for a real Redis client in production; this in-memory fallback
 * exists so the endpoint still works in dev/test without Redis running, and
 * so this file has no hard dependency on `ioredis`/`redis` being installed
 * (objective: don't introduce unnecessary dependencies).
 *
 * Entries are dropped explicitly when something the numbers depend on changes
 * (an order moves status, a review is left), so a vendor never waits out the
 * TTL to see their own action reflected.
 */

const store = new Map();
const MAX_ENTRIES = 2000;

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
  if (store.size >= MAX_ENTRIES) {
    // Make room: drop expired entries first, then the oldest ones.
    const now = Date.now();
    for (const [key, entry] of store) if (now > entry.expiresAt) store.delete(key);
    while (store.size >= MAX_ENTRIES) store.delete(store.keys().next().value);
  }
  store.set(buildKey(vendorId, timeframe), { value, expiresAt: Date.now() + ttlMs });
}

/** Forget every cached timeframe for a vendor. */
function invalidateVendor(vendorId) {
  const prefix = `vendor-analytics:${vendorId}:`;
  for (const key of store.keys()) if (key.startsWith(prefix)) store.delete(key);
}

module.exports = { get, set, invalidateVendor };

/**
 * PRODUCTION NOTE: replace this module's body with a Redis-backed
 * get/set/invalidateVendor (same function signatures) once Redis is available
 * in the deployment, e.g.:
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
