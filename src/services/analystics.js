const orderRepo = require("./orderRepo");
const vendorCustomerRepo = require("../models/VendorCustomer");
const { buildStatField } = require("./trend");
const { roundMoney } = require("../utils/money");
const { getPeriodRange } = require("./period");
const cache = require("./cache");
const { computePerformanceSeries } = require("./performance");
const { getWalletView } = require("./walletService");
const Vendor = require("../models/Vendor");
const visitRepo = require("./Visitrepo");

// Feature flag: flip to true for a vendor once its historical backfill into
// VendorCustomer has completed (see migrations/backfillVendorCustomer.js).
// Kept as a simple function so it can later read from a DB flag / config
// service without changing call sites.
function vendorHasCustomerRollup(/* vendorId */) {
  return process.env.VENDOR_CUSTOMER_ROLLUP_ENABLED === "true";
}

async function getNewCustomerCount(vendorId, start, end) {
  if (vendorHasCustomerRollup(vendorId)) {
    return vendorCustomerRepo.countNewCustomers(vendorId, start, end);
  }
  return orderRepo.countNewCustomersFallback(vendorId, start, end);
}

/**
 * Orchestrates all analytics reads for a vendor and shapes them into the
 * existing API contract. Pure orchestration + shaping — no Express objects
 * in here, so this is directly unit-testable.
 *
 * The wallet is always read fresh and never cached: a withdrawal has to show
 * up in the balance immediately. Only the heavier order statistics are
 * cached (45s).
 */
async function getVendorAnalytics(vendorId, timeframeInput) {
  const cached = cache.get(vendorId, timeframeInput);
  if (cached) {
    return { data: { ...cached.data, wallet: await getWalletView(vendorId) } };
  }

  const { start, end, prevStart, prevEnd, bucketUnit, bucketCount } = getPeriodRange(timeframeInput);

  const [
    current,
    previous,
    performanceData,
    wallet,
    recentOrdersRaw,
    newCustomers,
    avgPrepMinutes,
    vendorDoc,
    visits,
    previousVisits,
  ] = await Promise.all([
    orderRepo.computePeriodStats(vendorId, start, end),
    orderRepo.computePeriodStats(vendorId, prevStart, prevEnd),
    computePerformanceSeries({
      vendorId,
      start,
      end,
      bucketUnit,
      bucketCount,
      computePerformanceBuckets: orderRepo.computePerformanceBuckets,
    }),
    getWalletView(vendorId),
    orderRepo.findRecentOrders(vendorId, 4),
    getNewCustomerCount(vendorId, start, end),
    orderRepo.computeAveragePrepMinutes(vendorId, start, end),
    Vendor.findById(vendorId).select("rating").lean(),
    visitRepo.computeVisitStats(vendorId, start, end),
    visitRepo.computeVisitStats(vendorId, prevStart, prevEnd),
  ]);

  const avgOrderValue = current.orders > 0 ? roundMoney(current.revenue / current.orders) : 0;

  // Orders don't carry their own rating, so the period rating is usually
  // null. Fall back to the vendor's overall rating (the one customers see on
  // the store card). When falling back, the previous value is set equal to
  // it so the card shows "no change" instead of a made-up jump from 0.
  const round1 = (n) => Math.round(n * 10) / 10;
  const vendorRating = vendorDoc?.rating != null ? round1(vendorDoc.rating) : null;
  const ratingValue =
    current.rating != null ? round1(current.rating) : vendorRating ?? 0;
  const ratingPrevious = previous.rating != null ? round1(previous.rating) : ratingValue;

  // Share of visitors who went on to complete an order. Approximate: orders
  // and visitors are counted separately, so it's capped at 100%.
  const conversionRate =
    visits.visitors > 0
      ? Math.min(100, round1((current.orders / visits.visitors) * 100))
      : null;

  const data = {
    stats: {
      visitors: buildStatField({
        label: "Store visitors",
        value: visits.visitors,
        previous: previousVisits.visitors,
        changeType: "percentage",
      }),
      revenue: buildStatField({
        label: "Total revenue",
        value: roundMoney(current.revenue),
        previous: previous.revenue,
        unit: "NGN",
        changeType: "percentage",
      }),
      orders: buildStatField({
        label: "Total orders",
        value: current.orders,
        previous: previous.orders,
        changeType: "percentage",
      }),
      customers: buildStatField({
        label: "Active customers",
        value: current.customers,
        previous: previous.customers,
        changeType: "percentage",
      }),
      rating: buildStatField({
        label: "Average rating",
        value: ratingValue,
        previous: ratingPrevious,
        unit: "stars",
        changeType: "absolute",
      }),
    },

    performanceData,

    recentOrders: recentOrdersRaw.map((o) => ({
      id: `#${String(o._id).slice(-4)}`,
      customer: o.customer?.name || "Customer",
      items: o.items?.length || 0,
      total: o.pricing?.itemsTotal ?? 0,
      status: o.status,
      time: o.createdAt,
    })),

    quickStats: {
      avgOrderValue,
      newCustomers,
      rating: ratingValue,
      avgPrepTimeMinutes: avgPrepMinutes,
      pageViews: visits.views,
      conversionRate,
    },
  };

  cache.set(vendorId, timeframeInput, { data }, 45_000);
  return { data: { ...data, wallet } };
}

module.exports = { getVendorAnalytics };