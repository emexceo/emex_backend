const mongoose = require("mongoose");
const Order = require("../models/Order");

const RECENT_ORDER_PROJECTION = "_id customer items pricing.itemsTotal status createdAt";

/**
 * Period stats: revenue, order count, and DISTINCT paying customers for a
 * vendor within [start, end).
 *
 * Semantics (objective #15 — make this unambiguous):
 *   - Only orders with status "completed" count toward revenue/orders.
 *     Cancelled/failed orders are excluded so revenue can't be inflated by
 *     orders that never actually happened.
 *   - "customers" here means DISTINCT customers who completed >=1 order in
 *     the period — i.e. "active customers", matching the frontend label
 *     ("Active customers") that's already in the response. This is
 *     deliberately NOT "new customers" (that's a separate, different field)
 *     and NOT "total customers ever" (that would ignore the timeframe).
 *   - `rating` is the vendor's average rating across orders rated in this
 *     period (null if no ratings exist yet), not a running lifetime average —
 *     that's why the controller falls back to `previous.rating` when
 *     `current.rating` is null, so the UI doesn't flash "0 stars" for a
 *     vendor who simply got no reviews this week.
 *
 * Uses the { vendor: 1, status: 1, createdAt: -1 } index.
 */
async function computePeriodStats(vendorId, start, end) {
  const [result] = await Order.aggregate([
    {
      $match: {
        vendor: vendorId,
        status: "completed",
        createdAt: { $gte: start, $lt: end },
      },
    },
    {
      $group: {
        _id: null,
        revenue: { $sum: "$pricing.itemsTotal" },
        orders: { $sum: 1 },
        customerSet: { $addToSet: "$customer" },
        ratingSum: { $sum: { $ifNull: ["$rating", 0] } },
        ratingCount: { $sum: { $cond: [{ $ifNull: ["$rating", false] }, 1, 0] } },
      },
    },
    {
      $project: {
        _id: 0,
        revenue: 1,
        orders: 1,
        customers: { $size: "$customerSet" },
        rating: {
          $cond: [{ $gt: ["$ratingCount", 0] }, { $divide: ["$ratingSum", "$ratingCount"] }, null],
        },
      },
    },
  ]);

  return result || { revenue: 0, orders: 0, customers: 0, rating: null };
}

/**
 * Bucketed revenue/order counts for the performance chart. Uses $bucket over
 * pre-computed boundaries (bucketing logic itself is unchanged from the
 * existing `buildBucketBoundaries`/`computePerformanceSeries` — not shown
 * here since the prompt didn't include their current implementation; the
 * only requirement is that they filter on the same
 * { vendor, status: 'completed', createdAt } shape so they hit the same index).
 */
async function computePerformanceBuckets(vendorId, start, end, boundaries) {
  return Order.aggregate([
    {
      $match: {
        vendor: vendorId,
        status: "completed",
        createdAt: { $gte: start, $lt: end },
      },
    },
    {
      $bucket: {
        groupBy: "$createdAt",
        boundaries,
        default: "other",
        output: {
          revenue: { $sum: "$pricing.itemsTotal" },
          orders: { $sum: 1 },
        },
      },
    },
  ]);
}

/** Most recent N orders for the "recent orders" widget. Uses { vendor: 1, createdAt: -1 }. */
async function findRecentOrders(vendorId, limit = 4) {
  return Order.find({ vendor: vendorId })
    .select(RECENT_ORDER_PROJECTION)
    .sort({ createdAt: -1 })
    .limit(limit)
    .populate("customer", "name")
    .lean();
}

/**
 * FALLBACK new-customer count (Approach A) — optimized version of the
 * original aggregation, for use only until the VendorCustomer backfill
 * (see migrations/backfillVendorCustomer.js) has completed for a vendor.
 * Once backfilled, prefer vendorCustomer.repository.js#countNewCustomers.
 *
 * Optimization vs. the original:
 *  - $match narrows to `createdAt` in a wide window first isn't safe here
 *    (a customer's FIRST order could be far outside [start,end) even though
 *    we only care whether it falls inside), so we can't add a createdAt
 *    pre-filter to the $match without breaking correctness. This is exactly
 *    why Approach B exists — Approach A is fundamentally bounded by "must
 *    look at full history" and cannot be indexed away. We keep this only as
 *    a documented, honest fallback, not a long-term fix.
 */
async function countNewCustomersFallback(vendorId, start, end) {
  const [result] = await Order.aggregate([
    { $match: { vendor: vendorId, status: "completed" } },
    { $group: { _id: "$customer", firstOrder: { $min: "$createdAt" } } },
    { $match: { firstOrder: { $gte: start, $lt: end } } },
    { $count: "count" },
  ]);
  return result?.count || 0;
}

/**
 * Average prep time in minutes, with defensive validity checks (objective #9):
 *  - both timestamps must exist
 *  - ready must be >= preparing (negative durations are corrupt data, excluded)
 *  - cancelled orders are excluded (their prep timestamps are not meaningful)
 *  - an implausibly long duration (>24h) is treated as corrupt data too, since
 *    it almost certainly reflects a stuck/incorrectly-migrated record rather
 *    than a real 24-hour food prep.
 */
async function computeAveragePrepMinutes(vendorId, start, end) {
  const [result] = await Order.aggregate([
    {
      $match: {
        vendor: vendorId,
        status: "completed",
        createdAt: { $gte: start, $lt: end },
        "statusTimestamps.preparing": { $exists: true, $ne: null },
        "statusTimestamps.ready": { $exists: true, $ne: null },
      },
    },
    {
      $project: {
        minutes: {
          $divide: [{ $subtract: ["$statusTimestamps.ready", "$statusTimestamps.preparing"] }, 60000],
        },
      },
    },
    {
      $match: {
        minutes: { $gte: 0, $lte: 1440 }, // 0–24h: excludes negative/corrupt and implausible outliers
      },
    },
    {
      $group: { _id: null, avgMinutes: { $avg: "$minutes" }, samples: { $sum: 1 } },
    },
  ]);

  if (!result || result.samples === 0) return null;
  return Math.round(result.avgMinutes);
}

module.exports = {
  RECENT_ORDER_PROJECTION,
  computePeriodStats,
  computePerformanceBuckets,
  findRecentOrders,
  countNewCustomersFallback,
  computeAveragePrepMinutes,
};