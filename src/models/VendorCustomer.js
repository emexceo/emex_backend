const mongoose = require("mongoose");
const { Schema } = mongoose;

/**
 * One row per (vendor, customer) pair. Maintained incrementally whenever an
 * order transitions to "completed" (see services/vendorCustomer.updater.js),
 * NOT recomputed from scratch on every dashboard load.
 *
 * This turns "how many new customers this period" from an O(all orders)
 * aggregation into an O(customers active this period) query — see write-up
 * section 4 for the full before/after.
 */
const vendorCustomerSchema = new Schema(
  {
    vendor: { type: Schema.Types.ObjectId, ref: "Vendor", required: true },
    customer: { type: Schema.Types.ObjectId, ref: "User", required: true },
    firstOrderAt: { type: Date, required: true },
    lastOrderAt: { type: Date, required: true },
    orderCount: { type: Number, required: true, default: 0 },
    totalSpent: { type: Number, required: true, default: 0 }, // NGN major units; see money.js note on kobo migration
  },
  { timestamps: true },
);

// One row per vendor+customer; also the lookup path for "is this a new
// customer" checks and for findOneAndUpdate upserts.
vendorCustomerSchema.index({ vendor: 1, customer: 1 }, { unique: true });

// Powers "new customers this period": vendor + firstOrderAt range.
vendorCustomerSchema.index({ vendor: 1, firstOrderAt: 1 });

module.exports = mongoose.model("VendorCustomer", vendorCustomerSchema);