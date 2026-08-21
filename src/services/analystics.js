const orderRepo = require("./orderRepo");
const transactionRepo = require("./transactionRepo");
const vendorCustomerRepo = require("../models/VendorCustomer");
const { computeWalletSummary } = require("./wallet");
const { buildStatField } = require("./trend");
const { roundMoney } = require("../utils/money");
const { getPeriodRange } = require("./period");
const cache = require("./cache");
const { computePerformanceSeries } = require("./performance");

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
 */
async function getVendorAnalytics(vendorId, timeframeInput) {
  const cached = cache.get(vendorId, timeframeInput);
  if (cached) return cached;

  const { start, end, prevStart, prevEnd, bucketUnit, bucketCount } = getPeriodRange(timeframeInput);

  const [
    current,
    previous,
    performanceData,
    walletTx,
    walletGroups,
    recentOrdersRaw,
    newCustomers,
    avgPrepMinutes,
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
    transactionRepo.findRecentTransactions(vendorId, 5),
    transactionRepo.getWalletBreakdown(vendorId),
    orderRepo.findRecentOrders(vendorId, 4),
    getNewCustomerCount(vendorId, start, end),
    orderRepo.computeAveragePrepMinutes(vendorId, start, end),
  ]);

  const wallet = computeWalletSummary(walletGroups);
  const avgOrderValue = current.orders > 0 ? roundMoney(current.revenue / current.orders) : 0;

  const response = {
    data: {
      stats: {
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
          // Fall back to previous period's rating so the UI doesn't flash
          // "0 stars" for a vendor with zero ratings *this* period.
          value: current.rating != null ? Math.round(current.rating * 10) / 10 : previous.rating || 0,
          previous: previous.rating ?? 0,
          unit: "stars",
          changeType: "absolute",
        }),
      },

      wallet: {
        balance: wallet.balance,
        pending: wallet.pending,
        available: wallet.available,
        transactions: walletTx.map((t) => ({
          id: t._id,
          type: t.type,
          amount: t.amount,
          description: t.description,
          date: t.createdAt,
        })),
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
        rating: current.rating != null ? Math.round(current.rating * 10) / 10 : 0,
        avgPrepTimeMinutes: avgPrepMinutes,
      },
    },
  };

  cache.set(vendorId, timeframeInput, response, 45_000);
  return response;
}

module.exports = { getVendorAnalytics };