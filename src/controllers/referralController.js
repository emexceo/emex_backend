const asyncHandler = require("express-async-handler");
const User = require("../models/User");
const cfg = require("../config/business");
const { getReferralSummary } = require("../services/points");
const { createPayout, verifyBankAccount, maskBank, PayoutError } = require("../services/payouts");
const { pointsToNaira } = require("../utils/points");

const withStatus = (res, err, fallback = 400) => {
  res.status(err.statusCode || fallback);
  return err;
};

// @desc   The logged-in user's referral code, points balance, referrals and history
// @route  GET /api/referrals/me
// @access Private
const getMyReferrals = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await getReferralSummary(req.user) });
});

// @desc   Withdraw points to a bank account (needs at least the minimum balance)
// @route  POST /api/referrals/withdraw   body: { points, bankCode, accountNumber }
// @access Private
const withdrawPoints = asyncHandler(async (req, res) => {
  const me = await User.findById(req.user._id).select("points");
  const balanceNaira = pointsToNaira(me?.points || 0);

  if (balanceNaira < cfg.MIN_POINTS_WITHDRAWAL_NGN) {
    res.status(400);
    throw new Error(
      `You can withdraw once your points are worth ₦${cfg.MIN_POINTS_WITHDRAWAL_NGN.toLocaleString("en-NG")}. You have ₦${balanceNaira.toLocaleString("en-NG")}.`,
    );
  }

  // Default to everything; otherwise a whole number of points, no less than the minimum.
  const points = req.body.points === undefined ? me.points : Number(req.body.points);
  if (!Number.isInteger(points) || points <= 0) {
    res.status(400);
    throw new Error("Enter a whole number of points.");
  }
  if (points > me.points) {
    res.status(400);
    throw new Error(`You only have ${me.points} points.`);
  }
  const amount = pointsToNaira(points);
  if (amount < cfg.MIN_POINTS_WITHDRAWAL_NGN) {
    res.status(400);
    throw new Error(`The minimum withdrawal is ₦${cfg.MIN_POINTS_WITHDRAWAL_NGN.toLocaleString("en-NG")} (${Math.ceil(cfg.MIN_POINTS_WITHDRAWAL_NGN / cfg.NAIRA_PER_POINT)} points).`);
  }

  try {
    const bank = await verifyBankAccount(req.body.bankCode, req.body.accountNumber);
    const payout = await createPayout({
      kind: "referral",
      owner: req.user._id,
      amount,
      points,
      bank,
      label: "Referral points withdrawal",
    });
    const fresh = await User.findById(req.user._id).select("points").lean();
    res.status(201).json({
      success: true,
      message:
        payout.status === "completed"
          ? "Withdrawal sent."
          : "Your withdrawal request has been received and is being processed.",
      data: {
        id: payout._id,
        amount: payout.amount,
        points,
        status: payout.status,
        bank: maskBank(payout.bank),
        pointsBalance: fresh?.points ?? 0,
      },
    });
  } catch (err) {
    if (err instanceof PayoutError || err.statusCode) throw withStatus(res, err, 502);
    throw err;
  }
});

module.exports = { getMyReferrals, withdrawPoints };
