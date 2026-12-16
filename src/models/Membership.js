const mongoose = require("mongoose");

//   awaiting_payment -> active -> expired
//                          \-> cancelled
// A membership is bought from one store's plan (see VendorRules.membership).
// The plan's terms are copied here so later edits to the plan don't change
// what a member already paid for.
const MEMBERSHIP_STATUSES = ["awaiting_payment", "active", "expired", "cancelled"];

const membershipSchema = new mongoose.Schema(
  {
    customer: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: "Vendor", required: true, index: true },
    vendorName: String,

    planId: { type: String, required: true },
    planName: { type: String, required: true },
    priceNgn: { type: Number, required: true, min: 0 },
    durationDays: { type: Number, required: true, min: 1 },
    bookingDiscountPercent: { type: Number, default: 0, min: 0, max: 100 },
    maxBookingsPerWeek: { type: Number, default: 0, min: 0 }, // 0 = unlimited

    status: { type: String, enum: MEMBERSHIP_STATUSES, default: "awaiting_payment" },
    startsAt: Date,
    endsAt: Date,

    payment: {
      reference: { type: String },
      status: { type: String, enum: ["none", "pending", "paid"], default: "pending" },
      paidAt: Date,
    },
    money: {
      base: { type: Number, default: 0 },
      platformFee: { type: Number, default: 0 },
      vendorEarning: { type: Number, default: 0 },
      processingFee: { type: Number, default: 0 },
      total: { type: Number, default: 0 },
    },
  },
  { timestamps: true },
);

membershipSchema.index({ customer: 1, vendor: 1, status: 1, endsAt: -1 });
membershipSchema.index({ "payment.reference": 1 }, { unique: true, sparse: true });

module.exports = mongoose.model("Membership", membershipSchema);
module.exports.MEMBERSHIP_STATUSES = MEMBERSHIP_STATUSES;
