const mongoose = require("mongoose");

//   awaiting_customer -> submitted -> processing -> completed
//         |                  \------------\-> rejected
//         \-> cancelled / expired
//
// awaiting_customer  the customer has the instructions and must pay / send
// submitted          the customer says they have, and gave a reference or tx hash
// processing         the hub is checking the payment and sending the payout
// completed          the payout was sent (payoutReference holds the proof)
// rejected           the hub refused it (reason given; refund handled by support)
const CRYPTO_ORDER_STATUSES = ["awaiting_customer", "submitted", "processing", "completed", "rejected", "cancelled", "expired"];
const FINAL_STATUSES = ["completed", "rejected", "cancelled"];

const cryptoOrderSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, unique: true, index: true },
    customer: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    offer: { type: mongoose.Schema.Types.ObjectId, ref: "CryptoOffer", required: true },

    // Frozen at order time: the rate and instructions the customer agreed to.
    type: { type: String, enum: ["buy", "sell", "swap"], required: true },
    token: { symbol: String, name: String },
    network: String,
    toToken: { symbol: String, name: String },
    toNetwork: String,
    rate: { type: Number, required: true },
    amountToken: { type: Number, required: true }, // buy/sell: the tokens; swap: tokens sent
    amountNgn: { type: Number, default: 0 }, // buy: naira paid; sell: naira received
    receiveAmount: { type: Number, required: true }, // buy: tokens; sell: naira; swap: toToken units
    receiveUnit: String, // "NGN" or a token symbol
    txTimeMins: Number,

    // What the customer must do (the hub's side).
    instructions: {
      kind: { type: String, enum: ["pay_bank", "send_crypto"] },
      bankName: String,
      accountNumber: String,
      accountName: String,
      depositAddress: String,
      depositMemo: String,
      network: String,
    },

    // Where the hub pays the customer (the customer's side), typed in by them.
    payout: {
      walletAddress: String,
      walletMemo: String,
      network: String,
      bankName: String,
      bankCode: String,
      accountNumber: String,
      accountName: String,
    },

    proof: {
      reference: { type: String, trim: true, maxlength: 120 }, // bank transfer reference / sender name
      txHash: { type: String, trim: true, maxlength: 200 },
      note: { type: String, trim: true, maxlength: 300 },
      submittedAt: Date,
    },

    status: { type: String, enum: CRYPTO_ORDER_STATUSES, default: "awaiting_customer", index: true },
    expiresAt: { type: Date, required: true },
    statusHistory: [{ status: String, by: { type: String, enum: ["customer", "admin", "system"] }, note: String, changedAt: { type: Date, default: Date.now }, _id: false }],

    // The hub's side of the handling.
    handledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    payoutReference: { type: String, trim: true, maxlength: 200 }, // tx hash or bank reference of what the hub sent
    adminNote: { type: String, trim: true, maxlength: 500 },
    rejectReason: { type: String, trim: true, maxlength: 300 },
    completedAt: Date,
  },
  { timestamps: true },
);

cryptoOrderSchema.index({ customer: 1, createdAt: -1 });
cryptoOrderSchema.index({ status: 1, createdAt: -1 });

cryptoOrderSchema.methods.pushStatus = function pushStatus(status, by, note) {
  this.status = status;
  this.statusHistory.push({ status, by, note, changedAt: new Date() });
};

module.exports = mongoose.model("CryptoOrder", cryptoOrderSchema);
module.exports.CRYPTO_ORDER_STATUSES = CRYPTO_ORDER_STATUSES;
module.exports.FINAL_STATUSES = FINAL_STATUSES;
