const mongoose = require("mongoose");
const { generateRiderCode } = require("../utils/codes");

const riderSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    vehicleType: {
      type: String,
      enum: ["bike", "motorcycle", "car", "bicycle", "on_foot"],
      default: "bicycle",
    },
    licensePlate: String,
    isAvailable: { type: Boolean, default: false }, // toggled online/offline by rider — independent of capacity below
    isApproved: { type: Boolean, default: false }, // admin verification
    currentLocation: {
      type: { type: String, enum: ["Point"], default: "Point" },
      coordinates: { type: [Number], default: [0, 0] }, // [lng, lat]
    },
    // Every order currently assigned to this rider (rider_assigned /
    // picked_up / on_the_way). The assignment service only assigns while
    // currentOrders.length is below maxConcurrentOrders; delivering or
    // cancelling an order pulls it back out. Waybills are NOT tracked here:
    // clients pick the rider themselves, so they don't count against capacity.
    currentOrders: [{ type: mongoose.Schema.Types.ObjectId, ref: "Order" }],
    maxConcurrentOrders: { type: Number, default: 100, min: 1 },

    // --- Earnings --------------------------------------------------------
    // revenue: everything this rider has ever earned (never goes down).
    // balance: the part of it still in their wallet, i.e. revenue minus
    //          payouts. A payout request moves money out of balance
    //          atomically; a failed payout puts it back.
    revenue: { type: Number, default: 0, min: 0 },
    balance: { type: Number, default: 0, min: 0 },

    // --- Performance -----------------------------------------------------
    // Delivery time = time the rider picked the parcel up -> time delivered.
    // The sum and the count are stored so the average updates with a single
    // atomic $inc, with no need to re-scan every past order.
    numDeliveries: { type: Number, default: 0 },
    totalDeliveryMinutes: { type: Number, default: 0 },
    timedDeliveries: { type: Number, default: 0 },
    avgDeliveryMinutes: { type: Number, default: null },
    rating: { type: Number, default: 0 }, // derived from avgDeliveryMinutes (see utils/rating.js)

    // --- Public page (channel 2: clients send waybills straight to the rider)
    publicCode: { type: String, unique: true, sparse: true, index: true },
    acceptingWaybills: { type: Boolean, default: true },
    showPhone: { type: Boolean, default: false }, // show phone number on the public page
    bio: { type: String, trim: true, maxlength: 280 },
  },
  { timestamps: true },
);

riderSchema.index({ currentLocation: "2dsphere" });

riderSchema.pre("validate", function assignPublicCode() {
  if (!this.publicCode) this.publicCode = generateRiderCode();
});

riderSchema.methods.hasCapacity = function hasCapacity() {
  return this.currentOrders.length < this.maxConcurrentOrders;
};

module.exports = mongoose.model("Rider", riderSchema);
