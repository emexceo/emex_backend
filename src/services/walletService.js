const mongoose = require("mongoose");
const Withdrawal = require("../models/Withdrawal");
const orderRepo = require("./orderRepo");
const { roundMoney } = require("../utils/money");

const MIN_WITHDRAWAL = Number(process.env.MIN_WITHDRAWAL_NGN) || 1000;

// Withdrawals that still count against the vendor's money: requested, in
// flight, held for manual payment, or paid out. Failed ones are released.
const COUNTED_STATUSES = ["pending", "processing", "queued", "completed"];

async function getCommittedWithdrawals(vendorId) {
  const [row] = await Withdrawal.aggregate([
    {
      $match: {
        vendor: new mongoose.Types.ObjectId(String(vendorId)),
        status: { $in: COUNTED_STATUSES },
      },
    },
    { $group: { _id: null, total: { $sum: "$amount" } } },
  ]);
  return row?.total ?? 0;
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
 */
async function getWalletSummary(vendorId) {
  const [earnings, committed] = await Promise.all([
    orderRepo.computeWalletEarnings(vendorId),
    getCommittedWithdrawals(vendorId),
  ]);

  const available = Math.max(0, earnings.completed - committed);

  return {
    balance: roundMoney(available + earnings.inProgress),
    pending: roundMoney(earnings.inProgress),
    available: roundMoney(available),
    minWithdrawal: MIN_WITHDRAWAL,
  };
}

function describeWithdrawal(w) {
  const last4 = String(w.bank?.accountNumber || "").slice(-4);
  const where = `${w.bank?.bankName || "bank"} ••${last4}`;
  // The status is shown as a badge by the UI, so it isn't repeated here.
  return `Withdrawal to ${where}`;
}

/** Wallet figures plus the 5 most recent movements (earnings and withdrawals). */
async function getWalletView(vendorId) {
  const [summary, recentEarnings, recentWithdrawals] = await Promise.all([
    getWalletSummary(vendorId),
    orderRepo.findRecentEarnings(vendorId, 5),
    Withdrawal.find({ vendor: vendorId }).sort({ createdAt: -1 }).limit(5).lean(),
  ]);

  const transactions = [
    ...recentEarnings.map((o) => ({
      id: o._id,
      type: "order_payment",
      amount: o.pricing?.itemsTotal ?? 0,
      description: `Order #${String(o._id).slice(-4)}${o.customer?.name ? ` from ${o.customer.name}` : ""}`,
      date: o.deliveredAt || o.updatedAt,
    })),
    ...recentWithdrawals.map((w) => ({
      id: w._id,
      type: "withdrawal",
      status: w.status,
      amount: w.amount,
      description: describeWithdrawal(w),
      date: w.createdAt,
    })),
  ]
    .sort((a, b) => new Date(b.date) - new Date(a.date))
    .slice(0, 5);

  return { ...summary, transactions };
}

module.exports = { getWalletSummary, getWalletView, MIN_WITHDRAWAL };