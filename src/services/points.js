const User = require("../models/User");
const Order = require("../models/Order");
const PointsEntry = require("../models/PointsEntry");
const cfg = require("../config/business");
const { generateReferralCode } = require("../utils/codes");
const { pointsToNaira } = require("../utils/points");

class PointsError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

/** Gives the user a referral code if they don't have one yet (older accounts). */
async function ensureReferralCode(user) {
  if (user.referralCode) return user.referralCode;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = generateReferralCode();
    try {
      // Only set it if still empty, so two requests can't give the user two codes.
      const updated = await User.findOneAndUpdate(
        { _id: user._id, $or: [{ referralCode: { $exists: false } }, { referralCode: null }] },
        { $set: { referralCode: code } },
        { new: true },
      );
      if (updated) {
        user.referralCode = updated.referralCode;
        return updated.referralCode;
      }
      const current = await User.findById(user._id).select("referralCode").lean();
      if (current?.referralCode) {
        user.referralCode = current.referralCode;
        return current.referralCode;
      }
    } catch (err) {
      if (err.code !== 11000) throw err; // code collision: try another
    }
  }
  throw new PointsError("Could not create a referral code. Please try again.", 500);
}

async function addEntry(fields) {
  try {
    return await PointsEntry.create(fields);
  } catch (err) {
    if (err.code === 11000) return null; // already recorded
    // The balance has already changed; the ledger row is the history, so a
    // failure here is logged, not thrown.
    console.error("[points] could not write ledger entry:", err.message);
    return null;
  }
}

/**
 * Pays the referrer of `refereeId` once. Safe to call repeatedly: the
 * `referralBonusPaid` flag is flipped atomically, so only one call pays.
 * Returns the referrer's new balance, or null if nothing was paid.
 */
async function awardReferralBonus(refereeId) {
  const claimed = await User.findOneAndUpdate(
    { _id: refereeId, referredBy: { $ne: null }, referralBonusPaid: { $ne: true } },
    { $set: { referralBonusPaid: true } },
    { new: false },
  );
  if (!claimed) return null;

  const points = cfg.POINTS_PER_REFERRAL;
  try {
    const referrer = await User.findOneAndUpdate(
      { _id: claimed.referredBy, isActive: true },
      { $inc: { points, pointsEarned: points } },
      { new: true },
    );
    if (!referrer) {
      await User.updateOne({ _id: refereeId }, { $set: { referralBonusPaid: false } });
      return null;
    }
    await addEntry({
      user: referrer._id,
      type: "referral_bonus",
      points,
      nairaValue: pointsToNaira(points),
      balanceAfter: referrer.points,
      relatedUser: claimed._id,
      note: `${claimed.name} joined with your code`,
    });
    return referrer.points;
  } catch (err) {
    await User.updateOne({ _id: refereeId }, { $set: { referralBonusPaid: false } });
    throw err;
  }
}

/**
 * Takes `points` off the user's balance, atomically and only if they have
 * enough. Returns the new balance. Pair every successful call with either a
 * ledger entry (recordSpend) or restorePoints() if the thing being paid for
 * falls through.
 */
async function reservePoints(userId, points) {
  if (!Number.isInteger(points) || points <= 0) throw new PointsError("Invalid number of points");
  const user = await User.findOneAndUpdate(
    { _id: userId, points: { $gte: points } },
    { $inc: { points: -points } },
    { new: true },
  );
  if (!user) throw new PointsError("You don't have enough points for this.", 409);
  return user.points;
}

/** Puts reserved points back (the order or withdrawal didn't go through). */
async function restorePoints(userId, points) {
  if (!Number.isInteger(points) || points <= 0) return null;
  const user = await User.findByIdAndUpdate(userId, { $inc: { points } }, { new: true });
  return user ? user.points : null;
}

async function recordSpend({ userId, points, balanceAfter, type, order, payout, note }) {
  return addEntry({
    user: userId,
    type,
    points: -points,
    nairaValue: -pointsToNaira(points),
    balanceAfter,
    order: order || null,
    payout: payout || null,
    note,
  });
}

/** Returns the points an order used if it is cancelled. Idempotent. */
async function refundOrderPoints(order) {
  const used = order?.payment?.pointsUsed || 0;
  if (used <= 0) return false;

  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, "payment.pointsRefunded": { $ne: true }, "payment.pointsUsed": { $gt: 0 } },
    { $set: { "payment.pointsRefunded": true } },
    { new: false },
  );
  if (!claimed) return false;

  const user = await User.findByIdAndUpdate(order.customer, { $inc: { points: used } }, { new: true });
  if (user) {
    await addEntry({
      user: user._id,
      type: "order_refund",
      points: used,
      nairaValue: pointsToNaira(used),
      balanceAfter: user.points,
      order: order._id,
      note: `Order #${String(order._id).slice(-4)} cancelled`,
    });
  }
  return true;
}

/** Everything the referral page shows. */
async function getReferralSummary(user) {
  const code = await ensureReferralCode(user);
  const [fresh, referred, history] = await Promise.all([
    User.findById(user._id).select("points pointsEarned").lean(),
    User.find({ referredBy: user._id }).select("name isVerified referralBonusPaid createdAt").sort("-createdAt").limit(50).lean(),
    PointsEntry.find({ user: user._id }).sort("-createdAt").limit(30).lean(),
  ]);

  const points = fresh?.points || 0;
  const nairaValue = pointsToNaira(points);
  const minNaira = cfg.MIN_POINTS_WITHDRAWAL_NGN;

  return {
    referralCode: code,
    points,
    pointsEarned: fresh?.pointsEarned || 0,
    nairaValue,
    rules: {
      pointsPerReferral: cfg.POINTS_PER_REFERRAL,
      nairaPerPoint: cfg.NAIRA_PER_POINT,
      minWithdrawalNaira: minNaira,
      minWithdrawalPoints: Math.ceil(minNaira / cfg.NAIRA_PER_POINT),
      bonusOnFirstOrder: cfg.REFERRAL_REQUIRES_FIRST_ORDER,
    },
    canWithdraw: nairaValue >= minNaira,
    referrals: referred.map((r) => ({
      // Only the first name: this is a list of other people.
      name: String(r.name || "").split(" ")[0],
      joinedAt: r.createdAt,
      status: r.referralBonusPaid ? "rewarded" : "pending",
    })),
    history: history.map((h) => ({
      _id: h._id,
      type: h.type,
      points: h.points,
      nairaValue: h.nairaValue,
      note: h.note,
      createdAt: h.createdAt,
    })),
  };
}

module.exports = {
  PointsError,
  ensureReferralCode,
  awardReferralBonus,
  reservePoints,
  restorePoints,
  recordSpend,
  refundOrderPoints,
  getReferralSummary,
  addEntry,
};
