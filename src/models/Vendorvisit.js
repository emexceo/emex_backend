const mongoose = require("mongoose");

// One row per (vendor, visitor, day). A visitor opening the same store ten
// times in a day is one row with views = 10, so the collection grows with
// unique visitors rather than with every page load.
//
// `visitor` is a random id the browser generates and keeps (no name, email
// or IP address is stored). `day` is the calendar day in Lagos time.
const vendorVisitSchema = new mongoose.Schema({
  vendor: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Vendor",
    required: true,
  },
  visitor: { type: String, required: true },
  day: { type: String, required: true }, // "YYYY-MM-DD"
  views: { type: Number, default: 0 },
  firstVisitAt: { type: Date, required: true },
  lastVisitAt: { type: Date },
});

// Makes the per-day upsert safe: two simultaneous requests can't create two rows.
vendorVisitSchema.index({ vendor: 1, visitor: 1, day: 1 }, { unique: true });
// For the analytics range queries.
vendorVisitSchema.index({ vendor: 1, firstVisitAt: -1 });
// Visit rows are only needed for the dashboard's comparison periods, so
// they're deleted automatically after ~400 days.
vendorVisitSchema.index({ firstVisitAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 400 });

module.exports = mongoose.model("VendorVisit", vendorVisitSchema);