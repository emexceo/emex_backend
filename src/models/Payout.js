const mongoose = require("mongoose");

// Money leaving a rider's balance or a customer's referral points, sent to a
// bank account. (Vendor withdrawals keep their own Withdrawal model.)
//
// Statuses match Withdrawal:
//   pending    - created, Paystack not asked yet
//   processing - Paystack accepted the transfer, waiting for the final result
//   queued     - held for manual payment (MANUAL_PAYOUTS, or a Paystack account
//                that can't send transfers yet); the money stays reserved
//   completed  - money reached the bank
//   failed     - refused or reversed; the amount has gone back to the balance
const payoutSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["rider", "referral"], required: true, index: true },
    rider: { type: mongoose.Schema.Types.ObjectId, ref: "Rider", default: null },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },

    amount: { type: Number, required: true, min: 1 }, // naira
    points: { type: Number, default: 0 }, // referral payouts: points that were debited
    currency: { type: String, default: "NGN" },

    status: {
      type: String,
      enum: ["pending", "processing", "queued", "completed", "failed"],
      default: "pending",
      index: true,
    },
    // True while pending/processing/queued. The partial unique indexes below
    // allow one open payout per rider and one per user, which stops a
    // double-click from withdrawing the same money twice.
    open: { type: Boolean, default: true },
    reference: { type: String, required: true, unique: true },

    bank: { bankName: String, bankCode: String, accountNumber: String, accountName: String },
    recipientCode: String,
    transferCode: String,
    failureReason: String,
    completedAt: Date,
    paidManually: { type: Boolean, default: false },
    paymentReference: String,
    processedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    // The balance has been given back (failed payout). Guards against refunding twice.
    refunded: { type: Boolean, default: false },
  },
  { timestamps: true },
);

// Named so the partial unique indexes can't collide with the plain lookup
// ones (same key, same auto-name), which would stop them being built.
payoutSchema.index({ rider: 1 }, { name: "rider_lookup" });
payoutSchema.index({ user: 1 }, { name: "user_lookup" });
payoutSchema.index(
  { rider: 1 },
  { name: "rider_one_open", unique: true, partialFilterExpression: { open: true, rider: { $type: "objectId" } } },
);
payoutSchema.index(
  { user: 1 },
  { name: "user_one_open", unique: true, partialFilterExpression: { open: true, user: { $type: "objectId" } } },
);

module.exports = mongoose.model("Payout", payoutSchema);
