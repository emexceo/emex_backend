const mongoose = require("mongoose");
const Withdrawal = require("../models/Withdrawal");
const orderRepo = require("./orderRepo");
const serviceEarnings = require("./bookingEarnings");
const { roundMoney } = require("../utils/money");

const MIN_WITHDRAWAL = Number(process.env.MIN_WITHDRAWAL_NGN) || 1000;

// Withdrawals that still count against the vendor's money: requested, in
// flight, held for manual payment, or paid out. Failed ones are released.
const COUNTED_STATUSES = ["pending", "processing", "queued", "completed"];
// Requested but not yet in the bank.
const IN_TRANSIT_STATUSES = ["pending", "processing", "queued"];

async function getWithdrawalTotals(vendorId) {
  const rows = await Withdrawal.aggregate([
    {
      $match: {
        vendor: new mongoose.Types.ObjectId(String(vendorId)),
        status: { $in: COUNTED_STATUSES },
      },
    },
    { $group: { _id: "$status", total: { $sum: "$amount" } } },
  ]);
  const byStatus = Object.fromEntries(rows.map((r) => [r._id, r.total]));
  const inTransit = IN_TRANSIT_STATUSES.reduce((sum, s) => sum + (byStatus[s] ?? 0), 0);
  const completed = byStatus.completed ?? 0;
  return { committed: inTransit + completed, completed, inTransit };
}

async function getCommittedWithdrawals(vendorId) {
  return (await getWithdrawalTotals(vendorId)).committed;
}

/**
 * The single source of truth for "how much can this vendor withdraw".
 * Used by both the analytics page and the withdraw endpoint, so the number
 * the vendor sees is always the number the server enforces.
 *
 * Built from the vendor's orders (the items total of orders paid online), so
 * it never includes the delivery and service fees that belong to riders and
 * the platform, and always agrees with the revenue on the dashboard.
 *
 *   available = earnings from finished orders - withdrawals
 *   pending   = earnings from paid orders still in progress
 *   balance   = available + pending
 *
 * Also reported, for the vendor's own bookkeeping:
 *   totalEarned    - everything finished orders have ever earned online
 *   totalWithdrawn - money that has reached their bank
 *   inTransit      - withdrawals requested but not yet in the bank
 */
async function getWalletSummary(vendorId) {
  const [orderEarnings, serviceMoney, withdrawals] = await Promise.all([
    orderRepo.computeWalletEarnings(vendorId),
    serviceEarnings.computeBookingEarnings(vendorId),
    getWithdrawalTotals(vendorId),
  ]);
  // Orders and services share one wallet; services are the vendor's share after the platform's cut.
  const earnings = {
    completed: orderEarnings.completed + serviceMoney.completed,
    inProgress: orderEarnings.inProgress + serviceMoney.inProgress,
  };

  const available = Math.max(0, earnings.completed - withdrawals.committed);

  return {
    balance: roundMoney(available + earnings.inProgress),
    pending: roundMoney(earnings.inProgress),
    available: roundMoney(available),
    minWithdrawal: MIN_WITHDRAWAL,
    totalEarned: roundMoney(earnings.completed),
    totalWithdrawn: roundMoney(withdrawals.completed),
    inTransit: roundMoney(withdrawals.inTransit),
  };
}

function describeWithdrawal(w) {
  const last4 = String(w.bank?.accountNumber || "").slice(-4);
  const where = `${w.bank?.bankName || "bank"} ••${last4}`;
  // The status is shown as a badge by the UI, so it isn't repeated here.
  return `Withdrawal to ${where}`;
}

const earningToTransaction = (o) => ({
  id: o._id,
  type: "order_payment",
  amount: o.pricing?.itemsTotal ?? 0,
  description: `Order #${String(o._id).slice(-4)}${o.customer?.name ? ` from ${o.customer.name}` : ""}`,
  date: o.deliveredAt || o.updatedAt,
});

const withdrawalToTransaction = (w) => ({
  id: w._id,
  type: "withdrawal",
  status: w.status,
  amount: w.amount,
  description: describeWithdrawal(w),
  date: w.createdAt,
});

const newestFirst = (a, b) => new Date(b.date) - new Date(a.date);

/** Wallet figures plus the 5 most recent movements (earnings and withdrawals). */
async function getWalletView(vendorId) {
  const [summary, recentEarnings, recentServices, recentWithdrawals] = await Promise.all([
    getWalletSummary(vendorId),
    orderRepo.findRecentEarnings(vendorId, 5),
    serviceEarnings.findRecentServiceEarnings(vendorId, 5),
    Withdrawal.find({ vendor: vendorId }).sort({ createdAt: -1 }).limit(5).lean(),
  ]);

  const transactions = [...recentEarnings.map(earningToTransaction), ...recentServices, ...recentWithdrawals.map(withdrawalToTransaction)]
    .sort(newestFirst)
    .slice(0, 5);

  return { ...summary, transactions };
}

/**
 * The full wallet history, one page at a time: earnings (finished, online-paid
 * orders) and withdrawals merged newest first. To page correctly across two
 * collections, the first `page * limit` rows of each are read and merged, so
 * the page size and page count are capped.
 */
const MAX_WALLET_WINDOW = 500;

async function getWalletTransactions(vendorId, { page = 1, limit = 15, type = "all" } = {}) {
  const window = Math.min(page * limit, MAX_WALLET_WINDOW);
  const wantEarnings = type === "all" || type === "order_payment";
  const wantWithdrawals = type === "all" || type === "withdrawal";

  const [earnings, services, withdrawals, earningCount, serviceCount, withdrawalCount] = await Promise.all([
    wantEarnings ? orderRepo.findRecentEarnings(vendorId, window) : [],
    wantEarnings ? serviceEarnings.findRecentServiceEarnings(vendorId, window) : [],
    wantWithdrawals ? Withdrawal.find({ vendor: vendorId }).sort({ createdAt: -1 }).limit(window).lean() : [],
    wantEarnings ? orderRepo.countEarnings(vendorId) : 0,
    wantEarnings ? serviceEarnings.countServiceEarnings(vendorId) : 0,
    wantWithdrawals ? Withdrawal.countDocuments({ vendor: vendorId }) : 0,
  ]);

  const merged = [...earnings.map(earningToTransaction), ...services, ...withdrawals.map(withdrawalToTransaction)].sort(newestFirst);
  const total = earningCount + serviceCount + withdrawalCount;
  const start = (page - 1) * limit;

  return {
    transactions: merged.slice(start, start + limit),
    total,
    page,
    pages: Math.max(1, Math.ceil(Math.min(total, MAX_WALLET_WINDOW) / limit)),
  };
}

module.exports = {
  getWalletSummary,
  getWalletView,
  getWalletTransactions,
  getCommittedWithdrawals,
  MIN_WITHDRAWAL,
};
