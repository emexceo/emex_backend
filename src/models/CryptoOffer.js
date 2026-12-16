const mongoose = require("mongoose");

// One thing the hub offers, from the CUSTOMER's point of view:
//   buy   customer pays naira, receives `token` on `network`
//   sell  customer sends `token` on `network` to depositAddress, receives naira
//   swap  customer sends `token`/`network` to depositAddress, receives `toToken`/`toNetwork`
const OFFER_TYPES = ["buy", "sell", "swap"];

const tokenSchema = new mongoose.Schema(
  {
    symbol: { type: String, required: true, trim: true, uppercase: true, maxlength: 12 },
    name: { type: String, trim: true, maxlength: 60 },
  },
  { _id: false },
);

const cryptoOfferSchema = new mongoose.Schema(
  {
    type: { type: String, enum: OFFER_TYPES, required: true, index: true },
    token: { type: tokenSchema, required: true },
    network: { type: String, required: true, trim: true, uppercase: true, maxlength: 20 },
    // swap only: what the customer receives
    toToken: { type: tokenSchema },
    toNetwork: { type: String, trim: true, uppercase: true, maxlength: 20 },

    // buy/sell: naira per 1 token. swap: units of toToken per 1 token.
    rate: { type: Number, required: true, min: 0 },

    // sell/swap: the hub's address the customer sends to (and memo/tag if the chain needs one).
    depositAddress: { type: String, trim: true, maxlength: 128 },
    depositMemo: { type: String, trim: true, maxlength: 60 },

    // In units of `token`.
    minAmount: { type: Number, default: 0, min: 0 },
    maxAmount: { type: Number, default: 0, min: 0 }, // 0 = no maximum

    // How long the hub usually takes once it has the customer's payment.
    txTimeMins: { type: Number, default: 15, min: 1, max: 24 * 60 },

    note: { type: String, trim: true, maxlength: 300 },
    isActive: { type: Boolean, default: true, index: true },
    sortOrder: { type: Number, default: 0 },
  },
  { timestamps: true },
);

cryptoOfferSchema.index({ isActive: 1, type: 1, sortOrder: 1 });

module.exports = mongoose.model("CryptoOffer", cryptoOfferSchema);
module.exports.OFFER_TYPES = OFFER_TYPES;
