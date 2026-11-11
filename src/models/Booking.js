const mongoose = require("mongoose");

//   pending -> confirmed -> completed
//        \          \-> no_show
//         \-> declined (vendor said no)      cancelled (customer or vendor, any time before the start)
const BOOKING_STATUSES = ["pending", "confirmed", "completed", "cancelled", "declined", "no_show"];
// Statuses that hold a slot (everything else frees it).
const ACTIVE_BOOKING_STATUSES = ["pending", "confirmed"];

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
  },
  { timestamps: true },
);

bookingSchema.index({ vendor: 1, startsAt: 1, status: 1 });
bookingSchema.index({ customer: 1, startsAt: -1 });

bookingSchema.methods.pushStatus = function pushStatus(status, by, note) {
  this.status = status;
  this.statusHistory.push({ status, by, note, changedAt: new Date() });
};

module.exports = mongoose.model("Booking", bookingSchema);
module.exports.BOOKING_STATUSES = BOOKING_STATUSES;
module.exports.ACTIVE_BOOKING_STATUSES = ACTIVE_BOOKING_STATUSES;
