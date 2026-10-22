const mongoose = require("mongoose");
const Order = require("../models/Order");

const RECENT_ORDER_PROJECTION = "_id customer items pricing.itemsTotal status createdAt";

// Aggregation pipelines don't cast ids like find() does, so make it explicit.
const toObjectId = (id) => new mongoose.Types.ObjectId(String(id));

/**
 * What counts as a completed sale. (There is no "completed" order status, so
 * filtering on one matches nothing.)
 *
 *   - delivery orders: `delivered`. `picked_up` only means the rider has
 *     collected it from the vendor, so it isn't done yet.
 *   - pickup orders (delivery: false): `picked_up`, which is their final step.
 *
 * Orders without a `delivery` flag (older ones) are treated as delivery.
 *
 * Want sales to show as soon as the customer has paid instead? Swap this for:
 *   { status: { $ne: "cancelled" }, "payment.status": "paid" }
 */
const COMPLETED_FILTER = {
  $or: [{ status: "delivered" }, { status: "picked_up", delivery: false }],
};

/**
 * Period stats: revenue, order count, and DISTINCT paying customers for a
 * vendor within [start, end).
 *
 * Semantics:
 *   - Only completed orders (see COMPLETED_FILTER) count toward revenue and
 *     orders. Cancelled or unfinished orders are excluded so revenue can't be
 *     inflated by orders that never actually happened.
 *   - Revenue is the items total, so delivery and service fees (which don't
 *     belong to the vendor) are not included.
 *   - "customers" here means DISTINCT customers who completed >=1 order in
 *     the period — i.e. "active customers", matching the frontend label
 *     ("Active customers") that's already in the response. This is
 *     deliberately NOT "new customers" (that's a separate, different field)
 *     and NOT "total customers ever" (that would ignore the timeframe).
 *   - `rating` is the average of the `rating` field on orders in this period
 *     (null if there are none), which is why the service falls back to
 *     `previous.rating`. NOTE: the Order schema has no `rating` field yet, so
 *     this is always null until one exists (or the service falls back to the
 *     vendor's own rating).
 */
async function computePeriodStats(vendorId, start, end) {
  const [result] = await Order.aggregate([
    {
      $match: {
        vendor: toObjectId(vendorId),
        ...COMPLETED_FILTER,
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
 * pre-computed boundaries (bucketing logic itself lives in
 * `computePerformanceSeries`); it just needs to filter on the same shape as
 * the stats above so the chart and the totals always agree.
 */
async function computePerformanceBuckets(vendorId, start, end, boundaries) {
  return Order.aggregate([
    {
      $match: {
        vendor: toObjectId(vendorId),
        ...COMPLETED_FILTER,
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
 * FALLBACK new-customer count (Approach A) — for use only until the
 * VendorCustomer backfill (see migrations/backfillVendorCustomer.js) has
 * completed for a vendor. Once backfilled, prefer
 * vendorCustomer.repository.js#countNewCustomers.
 *
 * A customer's FIRST order could be far outside [start,end) even though we
 * only care whether it falls inside, so there is no createdAt pre-filter
 * here: it has to look at the vendor's full history. That's exactly why
 * Approach B exists. This stays as a documented, honest fallback.
 */
async function countNewCustomersFallback(vendorId, start, end) {
  const [result] = await Order.aggregate([
    { $match: { vendor: toObjectId(vendorId), ...COMPLETED_FILTER } },
    { $group: { _id: "$customer", firstOrder: { $min: "$createdAt" } } },
    { $match: { firstOrder: { $gte: start, $lt: end } } },
    { $count: "count" },
  ]);
  return result?.count || 0;
}

// The first time an order entered `status`, read from statusHistory.
const statusTime = (status) => ({
  $arrayElemAt: [
    {
      $map: {
        input: {
          $filter: {
            input: { $ifNull: ["$statusHistory", []] },
            as: "h",
            cond: { $eq: ["$$h.status", status] },
          },
        },
        as: "h",
        in: "$$h.changedAt",
      },
    },
    0,
  ],
});

/**
 * Average prep time in minutes: from the order entering `preparing` to it
 * entering `ready_for_pickup`, read from statusHistory (the Order schema has
 * no separate timestamps field). Orders from before status changes were
 * recorded in statusHistory simply have no samples and are skipped.
 *
 * Defensive checks:
 *  - both timestamps must exist
 *  - ready must be >= preparing (negative durations are corrupt data)
 *  - an implausibly long duration (>24h) is treated as corrupt data too, since
 *    it almost certainly reflects a stuck record rather than a real 24-hour prep.
 */
async function computeAveragePrepMinutes(vendorId, start, end) {
  const [result] = await Order.aggregate([
    {
      $match: {
        vendor: toObjectId(vendorId),
        ...COMPLETED_FILTER,
        createdAt: { $gte: start, $lt: end },
      },
    },
    {
      $project: {
        preparingAt: statusTime("preparing"),
        readyAt: statusTime("ready_for_pickup"),
      },
    },
    { $match: { preparingAt: { $ne: null }, readyAt: { $ne: null } } },
    {
      $project: {
        minutes: { $divide: [{ $subtract: ["$readyAt", "$preparingAt"] }, 60000] },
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

// ---------------------------------------------------------------------------
// Wallet earnings
// ---------------------------------------------------------------------------

// Same definition as COMPLETED_FILTER, written as an aggregation expression.
const IS_COMPLETED_EXPR = {
  $or: [
    { $eq: ["$status", "delivered"] },
    { $and: [{ $eq: ["$status", "picked_up"] }, { $eq: ["$delivery", false] }] },
  ],
};

// Only money the platform actually holds for the vendor: orders paid online.
// Cash on delivery never passes through the wallet, and refunded orders drop
// out because their payment status is no longer "paid".
const ONLINE_PAID = { "payment.method": { $in: ["paystack", "points"] }, "payment.status": "paid" };

/**
 * What the vendor is owed, at their share of each order: the items total.
 * Delivery and service fees are paid by the customer too, but they belong to
 * the rider and the platform, so they are not wallet money (and they are not
 * in the dashboard revenue either, which keeps the two figures consistent).
 *
 *   completed  - finished orders: money the vendor can withdraw
 *   inProgress - paid but not finished yet, and not cancelled: pending
 */
async function computeWalletEarnings(vendorId) {
  const rows = await Order.aggregate([
    {
      $match: {
        vendor: toObjectId(vendorId),
        ...ONLINE_PAID,
        status: { $ne: "cancelled" },
      },
    },
    {
      $group: {
        _id: { $cond: [IS_COMPLETED_EXPR, "completed", "inProgress"] },
        total: { $sum: "$pricing.itemsTotal" },
      },
    },
  ]);
  const totals = Object.fromEntries(rows.map((r) => [r._id, r.total]));
  return { completed: totals.completed ?? 0, inProgress: totals.inProgress ?? 0 };
}

/** The latest finished, online-paid orders, shown as credits in the wallet. */
async function findRecentEarnings(vendorId, limit = 5) {
  return Order.find({ vendor: vendorId, ...ONLINE_PAID, ...COMPLETED_FILTER })
    .select("_id customer pricing.itemsTotal deliveredAt updatedAt")
    .sort({ updatedAt: -1 })
    .limit(limit)
    .populate("customer", "name")
    .lean();
}

module.exports = {
  RECENT_ORDER_PROJECTION,
  COMPLETED_FILTER,
  computeWalletEarnings,
  findRecentEarnings,
  computePeriodStats,
  computePerformanceBuckets,
  findRecentOrders,
  countNewCustomersFallback,
  computeAveragePrepMinutes,
};