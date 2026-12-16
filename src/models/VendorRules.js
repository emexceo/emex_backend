const mongoose = require("mongoose");

// How a service store works: cancellation terms, membership, home visits or
// laundry pickup, house rules. One document per store. The shape of each
// section is enforced by sanitizeRules() in config/serviceRules.js, so the
// sections are stored as-is (Mixed) and always replaced whole.
const vendorRulesSchema = new mongoose.Schema(
  {
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: "Vendor", required: true, unique: true },
    policy: { type: mongoose.Schema.Types.Mixed },
    membership: { type: mongoose.Schema.Types.Mixed },
    homeService: { type: mongoose.Schema.Types.Mixed },
    fulfilment: { type: mongoose.Schema.Types.Mixed },
    house: { type: mongoose.Schema.Types.Mixed },
  },
  { timestamps: true, minimize: false },
);

module.exports = mongoose.model("VendorRules", vendorRulesSchema);
