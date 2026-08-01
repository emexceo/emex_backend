const mongoose = require('mongoose');

const transactionSchema = new mongoose.Schema(
  {
    // Every transaction belongs to a user (customer paying, vendor being paid
    // out, or rider being paid out) so wallets/history can always be scoped.
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },

    type: {
      type: String,
      enum: ['order_payment', 'vendor_payout', 'rider_payout', 'refund'],
      required: true,
      index: true,
    },

    // What triggered this transaction. Optional because payouts may bundle
    // multiple orders rather than tie to a single one.
    order: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      default: null,
      index: true,
    },

    amount: {
      type: Number,
      required: true,
      min: [0, 'Amount cannot be negative'],
    },

    currency: {
      type: String,
      default: 'NGN',
    },

    method: {
      type: String,
      enum: ['bank_transfer', 'pay_with_bank', 'card'],
      default: 'bank_transfer',
    },

    status: {
      type: String,
      enum: ['pending', 'completed', 'failed', 'reversed'],
      default: 'pending',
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
      ref: 'User',
      default: null,
    },
    confirmedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

// Common query pattern: "this user's transactions of a given type, newest first"
transactionSchema.index({ user: 1, type: 1, createdAt: -1 });

// Generates a short, human-readable reference if one wasn't provided
// (e.g. "TXN-LK3F9A2B") so support/finance can reference a transaction
// without quoting a raw ObjectId.
transactionSchema.pre('validate', function (next) {
  if (!this.reference) {
    this.reference = `TXN-${Date.now().toString(36).toUpperCase()}${Math.random()
      .toString(36)
      .slice(2, 6)
      .toUpperCase()}`;
  }
  next();
});

module.exports = mongoose.model('Transaction', transactionSchema);