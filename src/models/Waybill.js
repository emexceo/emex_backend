const mongoose = require("mongoose");

// A package a client sends through one specific rider, from that rider's
// public page. This is the rider's second channel for work, next to the
// orders the assignment algorithm hands them.
//
//   awaiting_payment -> created -> picked_up -> in_transit -> delivered
//                                      \-> cancelled (by the rider, before pickup)
//
// A waybill is created as `awaiting_payment` with the fee already fixed by
// the server. It only becomes `created` once Paystack confirms the payment
// (from the client's confirm call or from the webhook, whichever comes first).
const WAYBILL_STATUSES = [
  "awaiting_payment",
  "created",
  "picked_up",
  "in_transit",
  "delivered",
  "cancelled",
];

const pointSchema = new mongoose.Schema(
  {
    address: { type: String, required: true, trim: true, maxlength: 300 },
    location: {
      type: { type: String, enum: ["Point"], default: "Point" },
      coordinates: { type: [Number], required: true }, // [lng, lat]
    },
    contactName: { type: String, trim: true, maxlength: 100 },
    contactPhone: { type: String, trim: true, maxlength: 30 },
  },
  { _id: false },
);

const waybillSchema = new mongoose.Schema(
  {
    waybillId: { type: String, required: true, unique: true, index: true },
    // "direct": sent through one rider's page, so `rider` is set from the start.
    // "open":   sent from the waybill hub without picking a rider. `rider` stays
    //           null until an approved rider claims it from the open board.
    dispatch: { type: String, enum: ["direct", "open"], default: "direct", index: true },
    rider: { type: mongoose.Schema.Types.ObjectId, ref: "Rider", default: null, index: true },
    claimedAt: Date,

    // The client who sent it. No account needed.
    sender: {
      name: { type: String, required: true, trim: true, maxlength: 100 },
      email: { type: String, required: true, lowercase: true, trim: true, maxlength: 200 },
      phone: { type: String, required: true, trim: true, maxlength: 30 },
    },

    pickup: { type: pointSchema, required: true },
    dropoff: { type: pointSchema, required: true },

    package: {
      description: { type: String, required: true, trim: true, maxlength: 300 },
      size: { type: String, enum: ["small", "medium", "large"], default: "small" },
      note: { type: String, trim: true, maxlength: 300 },
    },

    distanceKm: Number,
    fee: { type: Number, required: true, min: 0 }, // what the client pays
    riderPayout: { type: Number, default: 0 },
    riderCredited: { type: Boolean, default: false },

    payment: {
      reference: { type: String, required: true },
      status: { type: String, enum: ["pending", "paid"], default: "pending" },
      paidAt: Date,
    },

    status: { type: String, enum: WAYBILL_STATUSES, default: "awaiting_payment", index: true },
    statusHistory: [
      {
        status: { type: String, enum: WAYBILL_STATUSES },
        changedAt: { type: Date, default: Date.now },
        note: String,
        _id: false,
      },
    ],

    pickedUpAt: Date,
    deliveredAt: Date,
    deliveryMinutes: Number,

    cancelReason: String,
    // A paid waybill the rider cancelled: finance refunds it through Paystack.
    refundDue: { type: Boolean, default: false },
    refunded: { type: Boolean, default: false },
  },
  { timestamps: true },
);

waybillSchema.index({ rider: 1, status: 1, createdAt: -1 });
waybillSchema.index({ dispatch: 1, rider: 1, status: 1, createdAt: 1 }); // the open board
waybillSchema.index({ "payment.reference": 1 }, { unique: true });
// Unpaid drafts clean themselves up after a day.
waybillSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 24 * 60 * 60, partialFilterExpression: { status: "awaiting_payment" } },
);

waybillSchema.methods.pushStatus = function pushStatus(status, note) {
  const now = new Date();
  this.status = status;
  this.statusHistory.push({ status, note, changedAt: now });
  if (status === "picked_up" && !this.pickedUpAt) this.pickedUpAt = now;
  if (status === "delivered") {
    this.deliveredAt = this.deliveredAt || now;
    if (this.pickedUpAt) {
      this.deliveryMinutes = Math.round(((this.deliveredAt - this.pickedUpAt) / 60000) * 10) / 10;
    }
  }
};

module.exports = mongoose.model("Waybill", waybillSchema);
module.exports.WAYBILL_STATUSES = WAYBILL_STATUSES;
