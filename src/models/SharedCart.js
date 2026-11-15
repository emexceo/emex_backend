const mongoose = require("mongoose");

// A cart someone has asked a friend (or family, or a boss) to pay for. The
// owner builds the cart and the delivery details, shares the link or QR code,
// and whoever opens it can pay without an account. The order that comes out of
// it belongs to the owner: it is their order, delivered to their address, and
// the payment is recorded against them.
const sharedCartSchema = new mongoose.Schema(
  {
    // The unguessable part of the link, e.g. /pay/K7M2QX9PTH4W.
    code: { type: String, required: true, unique: true, index: true },

    owner: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: "Vendor", required: true },
    vendorName: String,
    vendorImage: String,

    orderType: { type: String, enum: ["delivery", "pickup"], required: true },

    // What was asked for. Prices are re-read from the menu when it is paid.
    items: [
      {
        _id: false,
        menuItem: { type: mongoose.Schema.Types.ObjectId, ref: "MenuItem", required: true },
        quantity: { type: Number, required: true, min: 1 },
      },
    ],
    // What the payer is shown (names and prices as they were when it was shared).
    lines: [{ _id: false, name: String, quantity: Number, unitPrice: Number, subtotal: Number }],

    deliveryAddress: {
      address: String,
      instructions: String,
      location: {
        type: { type: String, enum: ["Point"] },
        coordinates: { type: [Number] },
      },
    },

    // Fixed when the cart is shared, so the amount on the link never moves.
    pricing: {
      itemsTotal: { type: Number, required: true },
      deliveryFee: { type: Number, default: 0 },
      serviceFee: { type: Number, default: 0 },
      total: { type: Number, required: true },
    },

    note: { type: String, trim: true, maxlength: 200 }, // message from the owner to the payer

    status: {
      type: String,
      // needs_review: money arrived but the order couldn't be made (sold out,
      // price changed). The payment is flagged for refund.
      enum: ["open", "processing", "paid", "cancelled", "needs_review"],
      default: "open",
      index: true,
    },
    expiresAt: { type: Date, required: true },

    payer: { name: String, email: String },
    payment: {
      // One per attempt: Paystack won't reuse a reference, so each time the
      // payer opens the payment window it gets a fresh one.
      references: { type: [String], default: [] },
      reference: String, // the one that paid
      lastInitAt: Date,
      paidAt: Date,
    },

    order: { type: mongoose.Schema.Types.ObjectId, ref: "Order", default: null },
    failureReason: String,
  },
  { timestamps: true },
);

sharedCartSchema.index({ "payment.references": 1 });
sharedCartSchema.index({ owner: 1, status: 1, createdAt: -1 });

module.exports = mongoose.model("SharedCart", sharedCartSchema);
