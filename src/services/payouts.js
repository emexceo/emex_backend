const crypto = require("crypto");
const Payout = require("../models/Payout");
const Rider = require("../models/Rider");
const User = require("../models/User");
const PointsEntry = require("../models/PointsEntry");
const Transaction = require("../models/Transaction");
const {
  listBanks,
  resolveAccount,
  createTransferRecipient,
  initiateTransfer,
} = require("./paystackService");
const { addEntry } = require("./points");
const { pointsToNaira } = require("../utils/points");

// Same rules as vendor withdrawals: while the Paystack account can't send to
// third parties (or MANUAL_PAYOUTS=true), payouts are queued with the money
// reserved and paid by finance from the admin dashboard.
const PAYOUTS_NOT_ENABLED = /starter business|third party payouts/i;
const manualPayouts = () => process.env.MANUAL_PAYOUTS === "true";

class PayoutError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

const maskBank = (bank = {}) => ({
  bankName: bank.bankName,
  accountName: bank.accountName,
  accountLast4: String(bank.accountNumber || "").slice(-4),
});

/** Checks the bank + account with Paystack. The account name comes from Paystack, never from the client. */
async function verifyBankAccount(bankCode, accountNumber) {
  if (!/^\d{10}$/.test(String(accountNumber || "")) || !bankCode) {
    throw new PayoutError("Choose a bank and enter a 10-digit account number.");
  }
  const banks = await listBanks();
  const bank = banks.find((b) => b.code === String(bankCode));
  if (!bank) throw new PayoutError("That bank isn't supported.");
  const { accountName } = await resolveAccount(accountNumber, bank.code);
  return { bankName: bank.name, bankCode: bank.code, accountNumber: String(accountNumber), accountName };
}

/**
 * Pays money out of a rider's balance or a user's referral points.
 *
 * Order of events matters for safety:
 *   1. check the bank account (nothing has moved yet)
 *   2. take the money out of the balance in one atomic update, only if enough
 *   3. record the payout (a unique index allows one open payout per owner)
 *   4. ask Paystack to send it; any definite failure puts the money back
 */
async function createPayout({ kind, owner, amount, points = 0, bank, label }) {
  const ownerField = kind === "rider" ? "rider" : "user";
  const reference = `po-${kind}-${owner}-${crypto.randomBytes(6).toString("hex")}`.slice(0, 50);

  let recipientCode;
  if (!manualPayouts()) {
    try {
      recipientCode = await createTransferRecipient({
        name: bank.accountName,
        accountNumber: bank.accountNumber,
        bankCode: bank.bankCode,
      });
    } catch (err) {
      if (!(err.definitive && PAYOUTS_NOT_ENABLED.test(err.message))) throw err;
    }
  }

  // --- take the money out of the balance ---
  if (kind === "rider") {
    const debited = await Rider.findOneAndUpdate(
      { _id: owner, balance: { $gte: amount } },
      { $inc: { balance: -amount } },
      { new: true },
    );
    if (!debited) throw new PayoutError("You don't have enough balance for this payout.", 409);
  } else {
    const debited = await User.findOneAndUpdate(
      { _id: owner, points: { $gte: points } },
      { $inc: { points: -points } },
      { new: true },
    );
    if (!debited) throw new PayoutError("You don't have enough points for this withdrawal.", 409);
  }

  let payout;
  try {
    payout = await Payout.create({
      kind,
      [ownerField]: owner,
      amount,
      points,
      reference,
      bank,
      recipientCode,
    });
  } catch (err) {
    await giveBack({ kind, owner, amount, points });
    if (err.code === 11000) {
      throw new PayoutError("You already have a payout in progress. Please wait for it to finish.", 409);
    }
    throw err;
  }

  if (kind === "referral") {
    const user = await User.findById(owner).select("points").lean();
    await addEntry({
      user: owner,
      type: "withdrawal",
      points: -points,
      nairaValue: -amount,
      balanceAfter: user?.points ?? 0,
      payout: payout._id,
      note: `Withdrawal to ${bank.bankName} ••${bank.accountNumber.slice(-4)}`,
    });
  }

  // --- ask Paystack to send it ---
  try {
    if (manualPayouts() || !recipientCode) {
      throw Object.assign(new Error("Payouts are processed manually."), { manual: true });
    }
    const transfer = await initiateTransfer({
      amountKobo: Math.round(amount * 100),
      recipientCode,
      reference,
      reason: label || "Emexstores payout",
    });
    payout.transferCode = transfer.transferCode;
    if (transfer.status === "success") {
      payout.status = "completed";
      payout.open = false;
      payout.completedAt = new Date();
    } else {
      payout.status = "processing";
    }
    await payout.save();
  } catch (err) {
    if (err.manual || (err.definitive && PAYOUTS_NOT_ENABLED.test(err.message))) {
      payout.status = "queued";
      payout.failureReason = err.manual ? undefined : err.message;
      await payout.save();
    } else if (err.definitive) {
      // Paystack said no: nothing was sent, so give the money back.
      await settlePayout(payout, "failed", { reason: err.message });
      throw new PayoutError("We couldn't start this payout right now. Please try again later.", 502);
    } else {
      // No clear answer (timeout / 5xx): it may have gone through. Keep the
      // money reserved; the transfer webhook settles it either way.
      console.error(`Unconfirmed transfer for payout ${reference}:`, err.message);
      payout.status = "processing";
      await payout.save();
    }
  }
  return payout;
}

async function giveBack({ kind, owner, amount, points }) {
  if (kind === "rider") {
    await Rider.updateOne({ _id: owner }, { $inc: { balance: amount } });
  } else {
    await User.updateOne({ _id: owner }, { $inc: { points } });
  }
}

/**
 * Final state for a payout: "completed" or "failed". A failed payout returns
 * the money to the balance, exactly once. Completed and failed are final.
 */
async function settlePayout(payout, status, { reason, paymentReference, processedBy, manual } = {}) {
  const set = { status, open: false };
  if (reason) set.failureReason = reason;
  if (paymentReference) set.paymentReference = paymentReference;
  if (processedBy) set.processedBy = processedBy;
  if (status === "completed") {
    set.completedAt = new Date();
    if (manual) set.paidManually = true;
  }

  const updated = await Payout.findOneAndUpdate(
    { _id: payout._id, status: { $nin: ["completed", "failed"] } },
    { $set: set },
    { new: true },
  );
  if (!updated) return null; // already final

  if (status === "failed" && !updated.refunded) {
    const flagged = await Payout.findOneAndUpdate(
      { _id: updated._id, refunded: false },
      { $set: { refunded: true } },
      { new: true },
    );
    if (flagged) {
      await giveBack({
        kind: updated.kind,
        owner: updated.kind === "rider" ? updated.rider : updated.user,
        amount: updated.amount,
        points: updated.points,
      });
      if (updated.kind === "referral") {
        const user = await User.findById(updated.user).select("points").lean();
        await addEntry({
          user: updated.user,
          type: "withdrawal_refund",
          points: updated.points,
          nairaValue: pointsToNaira(updated.points),
          balanceAfter: user?.points ?? 0,
          payout: updated._id,
          note: "Withdrawal failed, points returned",
        });
      }
    }
  }

  if (status === "completed") {
    try {
      await Transaction.create({
        type: updated.kind === "rider" ? "rider_payout" : "referral_payout",
        user: updated.user || null,
        rider: updated.rider || null,
        amount: updated.amount,
        method: "bank_transfer",
        status: "success",
        reference: updated.reference,
        description: `Payout to ${updated.bank?.bankName || "bank"} ••${String(updated.bank?.accountNumber || "").slice(-4)}`,
        confirmedAt: new Date(),
      });
    } catch (err) {
      if (err.code !== 11000) console.error("Could not record payout transaction:", err.message);
    }
  }
  return updated;
}

module.exports = { createPayout, settlePayout, verifyBankAccount, maskBank, PayoutError };
