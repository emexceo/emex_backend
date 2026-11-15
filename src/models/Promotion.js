const mongoose = require("mongoose");

// A billboard slot on the homepage. A store buys a plan, pays through
// Paystack, and its slide runs for the plan's number of days. All live slides
// share the billboard and rotate in turn.
const promotionSchema = new mongoose.Schema(
  {
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: "Vendor", default: null, index: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },

    // "paid": bought by a store. "featured": placed by the Emexstores team
    // (a complimentary slot for a client), no payment involved.
    source: { type: String, enum: ["paid", "featured"], default: "paid" },

    plan: {
      id: String,
      label: String,
      days: Number,
    },
    amount: { type: Number, default: 0, min: 0 }, // naira

    // What the slide says.
    headline: { type: String, required: true, trim: true, maxlength: 60 },
    tagline: { type: String, trim: true, maxlength: 140, default: "" },
    image: { type: String, default: "" },
    ctaLabel: { type: String, trim: true, maxlength: 24, default: "Visit store" },
    // Where the slide goes when tapped, relative to the site ("/store/<id>").
    // Set from the vendor for paid slides; featured slides may set it directly.
    link: { type: String, default: "" },

    // awaiting_payment -> paid (running or scheduled) ; disabled by an admin.
    status: { type: String, enum: ["awaiting_payment", "paid", "disabled"], default: "awaiting_payment", index: true },
    startsAt: Date,
    endsAt: Date,

    payment: {
      reference: { type: String },
      status: { type: String, enum: ["pending", "paid"], default: "pending" },
      paidAt: Date,
    },

    views: { type: Number, default: 0 },
    clicks: { type: Number, default: 0 },
  },
  { timestamps: true },
);

promotionSchema.index({ status: 1, startsAt: 1, endsAt: 1 });
promotionSchema.index(
  { "payment.reference": 1 },
  { unique: true, partialFilterExpression: { "payment.reference": { $type: "string" } } },
);

/** running | scheduled | ended | awaiting_payment | disabled */
promotionSchema.methods.phase = function phase(now = new Date()) {
  if (this.status !== "paid") return this.status;
  if (this.startsAt > now) return "scheduled";
  if (this.endsAt <= now) return "ended";
  return "running";
};

module.exports = mongoose.model("Promotion", promotionSchema);
