const mongoose = require("mongoose");
const Order = require("../models/Order");
const { BUSINESS_TZ_OFFSET } = require("./period");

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

// Same definition as COMPLETED_FILTER, written as an aggregation expression.
const IS_COMPLETED_EXPR = {
  $or: [
    { $eq: ["$status", "delivered"] },
    { $and: [{ $eq: ["$status", "picked_up"] }, { $eq: ["$delivery", false] }] },
  ],
};

const IS_PICKUP_EXPR = { $or: [{ $eq: ["$delivery", false] }, { $eq: ["$orderType", "pickup"] }] };

// Every order a vendor received in [start, end), whatever its status.
const periodMatch = (vendorId, start, end) => ({
  vendor: toObjectId(vendorId),
  createdAt: { $gte: start, $lt: end },
});

// Only the finished ones — what revenue, orders and customers are built from.
const completedMatch = (vendorId, start, end) => ({
  ...periodMatch(vendorId, start, end),
  ...COMPLETED_FILTER,
});

const round1 = (n) => Math.round(n * 10) / 10;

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
 */
async function computePeriodStats(vendorId, start, end) {
  const [result] = await Order.aggregate([
    { $match: completedMatch(vendorId, start, end) },
    {
      $group: {
        _id: null,
        revenue: { $sum: "$pricing.itemsTotal" },
        orders: { $sum: 1 },
        customerSet: { $addToSet: "$customer" },
      },
    },
    {
      $project: {
        _id: 0,
        revenue: 1,
        orders: 1,
        customers: { $size: "$customerSet" },
      },
    },
  ]);

  return result || { revenue: 0, orders: 0, customers: 0 };
}

/**
 * Bucketed counts for the performance chart. Uses $bucket over pre-computed
 * boundaries (bucketing logic itself lives in `computePerformanceSeries`).
 *
 * Every order in the period is bucketed (so cancelled and still-open orders
 * show up), while `orders` and `revenue` only count completed ones, with the
 * same definition as the totals above so the chart and the cards always agree.
 * Orders are bucketed by the time they were PLACED.
 */
async function computePerformanceBuckets(vendorId, start, end, boundaries) {
  return Order.aggregate([
    { $match: periodMatch(vendorId, start, end) },
    {
      $bucket: {
        groupBy: "$createdAt",
        boundaries,
        default: "other",
        output: {
          placed: { $sum: 1 },
          cancelled: { $sum: { $cond: [{ $eq: ["$status", "cancelled"] }, 1, 0] } },
          orders: { $sum: { $cond: [IS_COMPLETED_EXPR, 1, 0] } },
          revenue: { $sum: { $cond: [IS_COMPLETED_EXPR, { $ifNull: ["$pricing.itemsTotal", 0] }, 0] } },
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
 * How the vendor's orders in the period broke down, in a single pass:
 *
 *   - by status (placed / completed / cancelled / still open)
 *   - completed sales: revenue, items sold, discounts given, delivery vs pickup
 *     and the payment method used
 *   - why orders were cancelled, and what they were worth
 *   - refunds
 */
async function computeOrderBreakdown(vendorId, start, end) {
  const [facets] = await Order.aggregate([
    { $match: periodMatch(vendorId, start, end) },
    {
      $facet: {
        statuses: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
        completed: [
          { $match: COMPLETED_FILTER },
          {
            $group: {
              _id: null,
              orders: { $sum: 1 },
              revenue: { $sum: { $ifNull: ["$pricing.itemsTotal", 0] } },
              discounts: { $sum: { $ifNull: ["$pricing.discount", 0] } },
              itemsSold: { $sum: { $sum: "$items.quantity" } },
              pointsValue: { $sum: { $ifNull: ["$payment.pointsValue", 0] } },
            },
          },
        ],
        byType: [
          { $match: COMPLETED_FILTER },
          {
            $group: {
              _id: { $cond: [IS_PICKUP_EXPR, "pickup", "delivery"] },
              orders: { $sum: 1 },
              revenue: { $sum: { $ifNull: ["$pricing.itemsTotal", 0] } },
            },
          },
        ],
        byPayment: [
          { $match: COMPLETED_FILTER },
          {
            $group: {
              _id: { $ifNull: ["$payment.method", "paystack"] },
              orders: { $sum: 1 },
              revenue: { $sum: { $ifNull: ["$pricing.itemsTotal", 0] } },
            },
          },
        ],
        cancelled: [
          { $match: { status: "cancelled" } },
          { $group: { _id: null, orders: { $sum: 1 }, value: { $sum: { $ifNull: ["$pricing.itemsTotal", 0] } } } },
        ],
        cancelReasons: [
          { $match: { status: "cancelled" } },
          { $group: { _id: { $ifNull: ["$cancelReason", "No reason given"] }, count: { $sum: 1 } } },
          { $sort: { count: -1 } },
          { $limit: 20 },
        ],
        refunded: [{ $match: { "payment.status": "refunded" } }, { $count: "count" }],
      },
    },
  ]);

  const f = facets || {};
  const statusCounts = Object.fromEntries((f.statuses || []).map((s) => [s._id, s.count]));
  const placed = Object.values(statusCounts).reduce((a, b) => a + b, 0);
  const done = f.completed?.[0] || { orders: 0, revenue: 0, discounts: 0, itemsSold: 0, pointsValue: 0 };
  const cancelled = f.cancelled?.[0] || { orders: 0, value: 0 };

  const pickBy = (rows, keys) =>
    Object.fromEntries(keys.map((k) => {
      const row = (rows || []).find((r) => r._id === k);
      return [k, { orders: row?.orders ?? 0, revenue: row?.revenue ?? 0 }];
    }));

  return {
    placed,
    completed: done.orders,
    cancelled: cancelled.orders,
    open: Math.max(0, placed - done.orders - cancelled.orders),
    statusCounts,
    revenue: done.revenue,
    discounts: done.discounts,
    itemsSold: done.itemsSold,
    pointsValue: done.pointsValue,
    cancelledValue: cancelled.value,
    refunded: f.refunded?.[0]?.count ?? 0,
    byType: pickBy(f.byType, ["delivery", "pickup"]),
    byPayment: pickBy(f.byPayment, ["paystack", "cash_on_delivery", "points"]),
    cancelReasons: (f.cancelReasons || []).map((r) => ({ reason: String(r._id).slice(0, 120), count: r.count })),
  };
}

/**
 * Units and revenue per menu item for completed orders in the period. The
 * line subtotal (unit price incl. options x quantity) is what the customer was
 * charged for that line, so item revenue adds up to the order revenue.
 */
async function computeItemSales(vendorId, start, end) {
  const rows = await Order.aggregate([
    { $match: completedMatch(vendorId, start, end) },
    { $unwind: "$items" },
    {
      $group: {
        _id: "$items.menuItem",
        name: { $first: "$items.name" },
        quantity: { $sum: "$items.quantity" },
        revenue: {
          $sum: {
            $ifNull: ["$items.subtotal", { $multiply: [{ $ifNull: ["$items.unitPrice", 0] }, "$items.quantity"] }],
          },
        },
        orders: { $sum: 1 },
      },
    },
    { $sort: { revenue: -1 } },
    { $limit: 500 },
  ]);
  return rows.map((r) => ({
    menuItem: String(r._id),
    name: r.name || "Item",
    quantity: r.quantity,
    revenue: r.revenue,
    orders: r.orders,
  }));
}

/**
 * Everyone who completed an order in [start, end), with their history with
 * this vendor, so "new" vs "returning" is known exactly: a customer is new when
 * their first-ever completed order is inside the period.
 *
 * Reads the vendor's completed orders up to `end` (a customer's first order can
 * be long before the period), which the { vendor, status } index serves.
 */
async function computeCustomerActivity(vendorId, start, end) {
  const rows = await Order.aggregate([
    { $match: { vendor: toObjectId(vendorId), ...COMPLETED_FILTER, createdAt: { $lt: end } } },
    {
      $group: {
        _id: "$customer",
        firstOrderAt: { $min: "$createdAt" },
        lastOrderAt: { $max: "$createdAt" },
        lifetimeOrders: { $sum: 1 },
        lifetimeSpent: { $sum: { $ifNull: ["$pricing.itemsTotal", 0] } },
        periodOrders: { $sum: { $cond: [{ $gte: ["$createdAt", start] }, 1, 0] } },
        periodSpent: {
          $sum: { $cond: [{ $gte: ["$createdAt", start] }, { $ifNull: ["$pricing.itemsTotal", 0] }, 0] },
        },
      },
    },
    { $match: { periodOrders: { $gt: 0 } } },
  ]);

  const startMs = start.getTime();
  const isNew = (r) => new Date(r.firstOrderAt).getTime() >= startMs;
  const newRows = rows.filter(isNew);
  const returningRows = rows.filter((r) => !isNew(r));
  const sum = (list, key) => list.reduce((acc, r) => acc + (r[key] || 0), 0);

  return {
    active: rows.length,
    newCustomers: newRows.length,
    returningCustomers: returningRows.length,
    // Customers who ordered more than once inside the period itself.
    repeatInPeriod: rows.filter((r) => r.periodOrders > 1).length,
    // Customers who have ordered from this store 2+ times, ever.
    repeatLifetime: rows.filter((r) => r.lifetimeOrders > 1).length,
    newRevenue: sum(newRows, "periodSpent"),
    returningRevenue: sum(returningRows, "periodSpent"),
    ordersPerCustomer: rows.length ? round1(sum(rows, "periodOrders") / rows.length) : 0,
    spendPerCustomer: rows.length ? Math.round(sum(rows, "periodSpent") / rows.length) : 0,
    top: rows
      .slice()
      .sort((a, b) => b.periodSpent - a.periodSpent)
      .slice(0, 5)
      .map((r) => ({
        customerId: String(r._id),
        orders: r.periodOrders,
        spent: r.periodSpent,
        lifetimeOrders: r.lifetimeOrders,
        lastOrderAt: r.lastOrderAt,
        isNew: isNew(r),
      })),
  };
}

/**
 * When orders arrive: completed orders and revenue for every (weekday, hour)
 * cell in business time. `day` is 1 = Sunday ... 7 = Saturday (Mongo's
 * $dayOfWeek); the service turns this into a Monday-first heatmap.
 */
async function computeTimePatterns(vendorId, start, end) {
  const rows = await Order.aggregate([
    { $match: completedMatch(vendorId, start, end) },
    {
      $group: {
        _id: {
          day: { $dayOfWeek: { date: "$createdAt", timezone: BUSINESS_TZ_OFFSET } },
          hour: { $hour: { date: "$createdAt", timezone: BUSINESS_TZ_OFFSET } },
        },
        orders: { $sum: 1 },
        revenue: { $sum: { $ifNull: ["$pricing.itemsTotal", 0] } },
      },
    },
  ]);
  return rows.map((r) => ({ day: r._id.day, hour: r._id.hour, orders: r.orders, revenue: r.revenue }));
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

// A missing field is not the same as null in an aggregation expression
// ({ $ne: ["$missing", null] } is true), so check the type instead.
const isDate = (expr) => ({ $eq: [{ $type: expr }, "date"] });

// Minutes between two dates, or null when either is missing or the gap is
// negative / implausibly long (> 24h): that is corrupt data or a stuck record,
// not a real duration, and shouldn't drag an average around.
const minutesBetween = (from, to) => ({
  $let: {
    vars: {
      gap: {
        $cond: [{ $and: [isDate(from), isDate(to)] }, { $divide: [{ $subtract: [to, from] }, 60000] }, null],
      },
    },
    in: { $cond: [{ $and: [{ $ne: ["$$gap", null] }, { $gte: ["$$gap", 0] }, { $lte: ["$$gap", 1440] }] }, "$$gap", null] },
  },
});

/**
 * Average operating times in minutes, for completed orders in the period. Each
 * one is null when no order had the timestamps needed (orders from before
 * status changes were recorded in statusHistory just have no samples).
 *
 *   accept     - order placed -> vendor confirmed it
 *   prep       - preparing -> ready for pickup
 *   delivery   - rider picked it up -> delivered (the rider's leg)
 *   fulfilment - order placed -> handed over (delivered, or picked up for pickup orders)
 */
async function computeOperationalTimes(vendorId, start, end) {
  const [result] = await Order.aggregate([
    { $match: completedMatch(vendorId, start, end) },
    {
      $project: {
        createdAt: 1,
        deliveryMinutes: 1,
        confirmedAt: statusTime("confirmed"),
        preparingAt: statusTime("preparing"),
        readyAt: statusTime("ready_for_pickup"),
        handedOverAt: {
          $cond: [IS_PICKUP_EXPR, statusTime("picked_up"), { $ifNull: ["$deliveredAt", statusTime("delivered")] }],
        },
      },
    },
    {
      $group: {
        _id: null,
        accept: { $avg: minutesBetween("$createdAt", "$confirmedAt") },
        prep: { $avg: minutesBetween("$preparingAt", "$readyAt") },
        fulfilment: { $avg: minutesBetween("$createdAt", "$handedOverAt") },
        delivery: {
          $avg: {
            $cond: [
              { $and: [{ $gte: [{ $ifNull: ["$deliveryMinutes", -1] }, 0] }, { $lte: [{ $ifNull: ["$deliveryMinutes", -1] }, 1440] }] },
              "$deliveryMinutes",
              null,
            ],
          },
        },
      },
    },
  ]);

  const round = (n) => (n == null ? null : Math.round(n));
  return {
    avgAcceptMinutes: round(result?.accept),
    avgPrepMinutes: round(result?.prep),
    avgDeliveryMinutes: round(result?.delivery),
    avgFulfilmentMinutes: round(result?.fulfilment),
  };
}

/**
 * Average prep time in minutes: from the order entering `preparing` to it
 * entering `ready_for_pickup`. Kept for callers that only need this one.
 */
async function computeAveragePrepMinutes(vendorId, start, end) {
  return (await computeOperationalTimes(vendorId, start, end)).avgPrepMinutes;
}

/**
 * FALLBACK new-customer count — superseded by computeCustomerActivity, which
 * answers the same question and more in one pass. Retained for the
 * VendorCustomer rollup path (see migrations/backfillVendorCustomer.js).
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

// ---------------------------------------------------------------------------
// Order history (paginated) and export
// ---------------------------------------------------------------------------

// What the vendor can filter order history by. "completed", "active" and
// "cancelled" are groups; the rest are exact statuses.
const ORDER_FILTERS = ["all", "completed", "active", "cancelled", ...Order.ORDER_STATUSES.filter((s) => s !== "cancelled")];

function buildHistoryFilter(vendorId, { start, end, status = "all" } = {}) {
  const filter = { vendor: toObjectId(vendorId) };
  if (start || end) {
    filter.createdAt = {};
    if (start) filter.createdAt.$gte = start;
    if (end) filter.createdAt.$lt = end;
  }
  if (status === "completed") Object.assign(filter, COMPLETED_FILTER);
  else if (status === "cancelled") filter.status = "cancelled";
  else if (status === "active") {
    filter.status = { $ne: "cancelled" };
    filter.$nor = [COMPLETED_FILTER];
  } else if (status !== "all") filter.status = status;
  return filter;
}

const HISTORY_PROJECTION =
  "_id customer items pricing payment.method payment.status orderType delivery status createdAt deliveredAt cancelReason";

async function findOrdersPage(vendorId, { start, end, status = "all", page = 1, limit = 15 } = {}) {
  const filter = buildHistoryFilter(vendorId, { start, end, status });
  const [orders, total] = await Promise.all([
    Order.find(filter)
      .select(HISTORY_PROJECTION)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate("customer", "name")
      .lean(),
    Order.countDocuments(filter),
  ]);
  return { orders, total };
}

const EXPORT_LIMIT = 5000;

async function findOrdersForExport(vendorId, { start, end, status = "all" } = {}) {
  return Order.find(buildHistoryFilter(vendorId, { start, end, status }))
    .select(HISTORY_PROJECTION)
    .sort({ createdAt: -1 })
    .limit(EXPORT_LIMIT)
    .populate("customer", "name")
    .lean();
}

// ---------------------------------------------------------------------------
// Wallet earnings
// ---------------------------------------------------------------------------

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

/** Total finished, online-paid orders for the vendor (for paging the wallet history). */
async function countEarnings(vendorId) {
  return Order.countDocuments({ vendor: vendorId, ...ONLINE_PAID, ...COMPLETED_FILTER });
}

module.exports = {
  RECENT_ORDER_PROJECTION,
  COMPLETED_FILTER,
  ORDER_FILTERS,
  EXPORT_LIMIT,
  computeWalletEarnings,
  findRecentEarnings,
  countEarnings,
  computePeriodStats,
  computePerformanceBuckets,
  findRecentOrders,
  findOrdersPage,
  findOrdersForExport,
  computeOrderBreakdown,
  computeItemSales,
  computeCustomerActivity,
  computeTimePatterns,
  computeOperationalTimes,
  countNewCustomersFallback,
  computeAveragePrepMinutes,
};
