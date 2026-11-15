const mongoose = require("mongoose");

// A vendor's request to move money out of their wallet to their bank account.
//
// Statuses:
//   pending    - created, Paystack not asked yet
//   processing - Paystack accepted the transfer, waiting for the final result
//   queued     - Paystack can't send payouts yet (starter business account);
//                held with the money reserved until paid manually or retried
//   completed  - money reached the bank (Paystack `transfer.success`)
//   failed     - refused, failed or reversed; the amount goes back to the wallet
//
// Pending, processing and completed withdrawals all count against the
// vendor's balance. Failed ones don't.
const withdrawalSchema = new mongoose.Schema(
  {
    vendor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Vendor",
      required: true,
    },
    amount: { type: Number, required: true, min: 1 }, // naira
    currency: { type: String, default: "NGN" },
    status: {
      type: String,
      enum: ["pending", "processing", "queued", "completed", "failed"],
      default: "pending",
    },
    // True while the withdrawal is pending/processing. The partial unique
    // index below allows only ONE in-flight withdrawal per vendor, which is
    // what stops a double-click (or two devices) from withdrawing the same
    // money twice.
    inFlight: { type: Boolean, default: true },
    reference: { type: String, required: true, unique: true },
    bank: {
      bankName: String,
      bankCode: String,
      accountNumber: String,
      accountName: String,
    },
    recipientCode: String, // Paystack recipient at request time, so a queued payout goes to the right account
    transferCode: String,
    failureReason: String,
    completedAt: Date,
    // Set when finance pays a queued withdrawal by hand and marks it completed.
    paidManually: { type: Boolean, default: false },
    // paidBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    paymentReference: String, // bank transfer reference / session ID for the manual payment
    paymentNote: String,
  },
  { timestamps: true },
);

// Named, so these two never collide: an unnamed unique index on { vendor: 1 }
// gets the same auto-name as a plain one, MongoDB refuses to build it, and
// the one-withdrawal-at-a-time rule silently stops being enforced.
withdrawalSchema.index({ vendor: 1 }, { name: "vendor_lookup" });
withdrawalSchema.index(
  { vendor: 1 },
  { name: "vendor_one_in_flight", unique: true, partialFilterExpression: { inFlight: true } },
);

module.exports = mongoose.model("Withdrawal", withdrawalSchema);