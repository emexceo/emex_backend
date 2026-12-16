const mongoose = require("mongoose");

//   awaiting_payment -> pending -> confirmed -> completed
//          \               \          \-> no_show
//           \-> expired     \-> declined (vendor said no)   cancelled (customer or vendor, before the start)
//
// A booking is created `awaiting_payment` and holds its slot for a few minutes
// while the customer pays. Paystack confirming the payment moves it to
// `pending` (the store must accept) or `confirmed` (the store auto-confirms).
// `expired` = never paid in time, or the store never replied before the start.
const { MODES } = require("../config/serviceRules");
const BOOKING_STATUSES = ["awaiting_payment", "pending", "confirmed", "completed", "cancelled", "declined", "no_show", "expired"];
// The store's live bookings: paid (or free) and not finished.
const ACTIVE_BOOKING_STATUSES = ["pending", "confirmed"];
// Statuses that hold a slot. awaiting_payment only holds it until holdExpiresAt.
const HOLDING_BOOKING_STATUSES = ["awaiting_payment", "pending", "confirmed"];

const bookingSchema = new mongoose.Schema(
  {
    bookingCode: { type: String, required: true, unique: true, index: true },
    customer: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: "Vendor", required: true },
    service: { type: mongoose.Schema.Types.ObjectId, ref: "Service", required: true },

    // Snapshots, so history reads correctly if the vendor edits or deletes the service.
    vendorName: String,
    serviceName: { type: String, required: true },
    price: { type: Number, default: 0 },
    priceType: { type: String, enum: ["fixed", "from"], default: "fixed" },
    durationMins: { type: Number, required: true },

    startsAt: { type: Date, required: true },
    endsAt: { type: Date, required: true },
    partySize: { type: Number, default: 1, min: 1 },

    contactName: { type: String, trim: true, maxlength: 100 },
    contactPhone: { type: String, trim: true, maxlength: 30 },
    note: { type: String, trim: true, maxlength: 300 },

    status: { type: String, enum: BOOKING_STATUSES, default: "pending" },
    statusHistory: [
      {
        status: { type: String, enum: BOOKING_STATUSES },
        changedAt: { type: Date, default: Date.now },
        by: { type: String, enum: ["customer", "vendor", "system"] },
        note: String,
        _id: false,
      },
    ],
    cancelReason: String,

    // How the customer receives the service (rules: home visit, pickup...).
    fulfilment: {
      mode: { type: String, enum: MODES, default: "in_store" },
      address: { type: String, trim: true, maxlength: 300 },
      fee: { type: Number, default: 0 },
    },

    // Member pricing, when the customer holds an active plan at this store.
    membership: {
      membership: { type: mongoose.Schema.Types.ObjectId, ref: "Membership" },
      planName: String,
      discountPercent: { type: Number, default: 0 },
    },

    // Frozen at booking time so later rule changes never change what was agreed.
    terms: {
      freeCancelHoursBefore: Number,
      lateCancelFeePercent: Number,
      noShowFeePercent: Number,
      arrivalGraceMins: Number,
      agreedToHouseRules: { type: Boolean, default: false },
    },

    // What the customer is charged and how it splits (see utils/bookingMoney.js).
    money: {
      servicePrice: { type: Number, default: 0 },
      discount: { type: Number, default: 0 },
      fulfilmentFee: { type: Number, default: 0 },
      base: { type: Number, default: 0 },
      platformFee: { type: Number, default: 0 },
      vendorEarning: { type: Number, default: 0 },
      processingFee: { type: Number, default: 0 },
      total: { type: Number, default: 0 },
    },
    payment: {
      required: { type: Boolean, default: false },
      reference: { type: String },
      status: { type: String, enum: ["none", "pending", "paid"], default: "none" },
      paidAt: Date,
    },
    holdExpiresAt: Date,

    // Set when the booking ends: how the money was finally split.
    settlement: {
      outcome: { type: String, enum: ["completed", "no_show", "late_cancel", "refund"] },
      retained: { type: Number, default: 0 },
      platformFee: { type: Number, default: 0 },
      vendorEarning: { type: Number, default: 0 },
      refundDue: { type: Number, default: 0 },
      settledAt: Date,
    },
    // Money owed back to the customer. Finance pays it and marks it refunded.
    refund: {
      status: { type: String, enum: ["none", "due", "refunded"], default: "none" },
      amount: { type: Number, default: 0 },
      reference: String,
      note: String,
      refundedAt: Date,
    },
  },
  { timestamps: true },
);

bookingSchema.index({ vendor: 1, startsAt: 1, status: 1 });
bookingSchema.index({ customer: 1, startsAt: -1 });
bookingSchema.index({ "payment.reference": 1 }, { unique: true, sparse: true });
bookingSchema.index({ "refund.status": 1 });

bookingSchema.methods.pushStatus = function pushStatus(status, by, note) {
  this.status = status;
  this.statusHistory.push({ status, by, note, changedAt: new Date() });
};

module.exports = mongoose.model("Booking", bookingSchema);
module.exports.BOOKING_STATUSES = BOOKING_STATUSES;
module.exports.ACTIVE_BOOKING_STATUSES = ACTIVE_BOOKING_STATUSES;
module.exports.HOLDING_BOOKING_STATUSES = HOLDING_BOOKING_STATUSES;
