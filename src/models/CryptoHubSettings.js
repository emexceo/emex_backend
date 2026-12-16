const mongoose = require("mongoose");

// The Crypto Hub's own settings. There is exactly one document (key "hub").
// The hub is run by the platform, not by vendors, so only admins edit this.
const cryptoHubSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: "hub", unique: true },
    enabled: { type: Boolean, default: true }, // false pauses new orders everywhere
    // Where customers send naira when they BUY crypto. More than one can be
    // active; the customer is shown the first active one.
    bankAccounts: [
      {
        id: { type: String, required: true },
        bankName: { type: String, required: true, trim: true, maxlength: 80 },
        accountNumber: { type: String, required: true, trim: true, maxlength: 20 },
        accountName: { type: String, required: true, trim: true, maxlength: 120 },
        isActive: { type: Boolean, default: true },
        _id: false,
      },
    ],
    // Shown to customers on the hub page (hours, what to expect, support contact).
    instructions: { type: String, trim: true, maxlength: 800, default: "" },
  },
  { timestamps: true },
);

module.exports = mongoose.model("CryptoHubSettings", cryptoHubSettingsSchema);
