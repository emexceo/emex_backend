const Transaction = require("../models/Transaction");

/**
 * Fields the UI actually renders for a transaction row. Keeping this in one
 * place means the .select() and the .map() in the service can't drift apart.
 */
const TRANSACTION_LIST_PROJECTION = "_id type amount description createdAt";

/**
 * Most recent N transactions for a vendor, regardless of the analytics
 * timeframe (see write-up section 11 for the UX reasoning on why this is
 * NOT scoped to the dashboard's current/previous period).
 *
 * Uses the { vendor: 1, createdAt: -1 } index.
 */
async function findRecentTransactions(vendorId, limit = 5) {
  return Transaction.find({ vendor: vendorId })
    .select(TRANSACTION_LIST_PROJECTION)
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();
}

/**
 * Grouped net amounts by {status, type} for the vendor's entire transaction
 * history. This intentionally does NOT filter by createdAt — wallet balance
 * is a running total, not a "this week" figure, unlike the other stats.
 *
 * Uses the { vendor: 1, status: 1 } index (type is low-cardinality so it's
 * cheap to add to the $group stage without its own index).
 */
async function getWalletBreakdown(vendorId) {
  return Transaction.aggregate([
    { $match: { vendor: vendorId } },
    {
      $group: {
        _id: { status: "$status", type: "$type" },
        net: { $sum: "$amount" },
      },
    },
    {
      $project: {
        _id: 0,
        status: "$_id.status",
        type: "$_id.type",
        net: 1,
      },
    },
  ]);
}

module.exports = { findRecentTransactions, getWalletBreakdown, TRANSACTION_LIST_PROJECTION };