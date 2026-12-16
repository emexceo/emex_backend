const mongoose = require("mongoose");

// Something a store does for a customer by appointment: a haircut, a table for
// four, an AC repair. Product stores sell MenuItems; service stores (and
// stores that do both) list Services, which customers book into time slots.
const serviceSchema = new mongoose.Schema(
  {
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: "Vendor", required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, trim: true, maxlength: 600 },
    image: { type: String, default: "" },
    category: { type: String, trim: true, maxlength: 60 }, // e.g. "Hair", "Tables"
    price: { type: Number, required: true, min: 0 },
    // "from" = starting price (final price agreed at the store), "fixed" = exact.
    priceType: { type: String, enum: ["fixed", "from"], default: "fixed" },
    durationMins: { type: Number, default: 30, min: 5, max: 12 * 60 },
    // Reservation-style services (a table, a hall) ask how many people.
    askPartySize: { type: Boolean, default: false },
    // Can the store do this one at the customer's location? Only matters when
    // the store's rules allow home visits; set false for e.g. a facial or a
    // treadmill session that needs the store's equipment.
    homeEligible: { type: Boolean, default: true },
    // false hides the service from the storefront entirely.
    isAvailable: { type: Boolean, default: true },
    // The vendor's "not available right now" switch: still listed, but it
    // can't be booked until the vendor turns it back on.
    soldOut: { type: Boolean, default: false },
  },
  { timestamps: true },
);

serviceSchema.index({ vendor: 1, category: 1 });

module.exports = mongoose.model("Service", serviceSchema);
