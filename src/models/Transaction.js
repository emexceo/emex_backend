const mongoose = require("mongoose");

const transactionSchema = new mongoose.Schema(
  {
    // Every transaction belongs to a user (customer paying, vendor being paid
    // out, or rider being paid out) so wallets/history can always be scoped.
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },

    vendor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Vendor",
      default: null,
      index: true,
    },

    vendorName: { type: String, trim: true },

    // Set for rider earnings and payouts.
    rider: { type: mongoose.Schema.Types.ObjectId, ref: "Rider", default: null, index: true },
    // Set for waybill payments.
    waybill: { type: mongoose.Schema.Types.ObjectId, ref: "Waybill", default: null },
    description: { type: String, trim: true },

    type: {
      type: String,
      enum: [
        "order_payment",
        "waybill_payment",
        "promotion_payment",
        "booking_payment",
        "membership_payment",
        "vendor_payout",
        "rider_payout",
        "rider_earning",
        "referral_payout",
        "refund",
      ],
      required: true,
      index: true,
    },

    // What triggered this transaction. Optional because payouts may bundle
    // multiple orders rather than tie to a single one.
    order: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      default: null,
      index: true,
    },

    amount: {
      type: Number,
      required: true,
      min: [0, "Amount cannot be negative"],
    },

    currency: {
      type: String,
      default: "NGN",
    },

    method: {
      type: String,
      enum: ["paystack", "bank_transfer", "points", "wallet"],
      default: "paystack",
    },

    status: {
      type: String,
      enum: ["pending", "success", "failed", "reversed"],
      default: "pending",
      index: true,
    },

    // Free-form details that vary by transaction type — e.g. sender bank name
    // for order_payment, payout batch id for vendor/rider payouts, reason for refund.
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },

    reference: {
      type: String,
      unique: true,
      sparse: true, // allows multiple docs without a reference during drafting/testing
      index: true,
    },

    // Who/what marked this completed — useful for payouts confirmed manually
    // by an admin, vs automatically by a payment webhook.
    confirmedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    confirmedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true },
);

// Common query pattern: "this user's transactions of a given type, newest first"
transactionSchema.index({ user: 1, type: 1, createdAt: -1 });

module.exports = mongoose.model("Transaction", transactionSchema);
