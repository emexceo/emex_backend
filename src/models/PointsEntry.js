const mongoose = require("mongoose");

// Ledger of every change to a user's points. User.points is the running
// balance; this is the history behind it (and what makes bonuses idempotent).
const pointsEntrySchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    type: {
      type: String,
      enum: [
        "referral_bonus", // +  someone registered with this user's code
        "order_payment", //  -  points spent on an order
        "order_refund", //   +  order cancelled, points returned
        "withdrawal", //     -  points withdrawn to a bank account
        "withdrawal_refund", // +  withdrawal failed, points returned
      ],
      required: true,
    },
    points: { type: Number, required: true }, // signed
    nairaValue: { type: Number, required: true }, // signed
    balanceAfter: { type: Number, required: true },
    relatedUser: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    order: { type: mongoose.Schema.Types.ObjectId, ref: "Order", default: null },
    payout: { type: mongoose.Schema.Types.ObjectId, ref: "Payout", default: null },
    note: String,
  },
  { timestamps: true },
);

pointsEntrySchema.index({ user: 1, createdAt: -1 });
// One bonus per referred user, ever, even if two requests race.
pointsEntrySchema.index(
  { user: 1, relatedUser: 1 },
  { unique: true, partialFilterExpression: { type: "referral_bonus" } },
);
// One refund per order.
pointsEntrySchema.index(
  { user: 1, order: 1, type: 1 },
  { unique: true, partialFilterExpression: { type: "order_refund" } },
);

module.exports = mongoose.model("PointsEntry", pointsEntrySchema);
