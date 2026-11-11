const mongoose = require("mongoose");

// A vendor's saved bank account for payouts, plus the Paystack transfer
// recipient created from it, so repeat withdrawals don't re-register it.
const payoutAccountSchema = new mongoose.Schema(
  {
    vendor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Vendor",
      required: true,
      unique: true,
    },
    bankName: { type: String, required: true },
    bankCode: { type: String, required: true },
    accountNumber: { type: String, required: true },
    accountName: { type: String, required: true },
    recipientCode: { type: String, required: true },
  },
  { timestamps: true },
);

module.exports = mongoose.model("PayoutAccount", payoutAccountSchema);