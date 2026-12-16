const crypto = require("crypto");
const mongoose = require("mongoose");
const CryptoHubSettings = require("../models/CryptoHubSettings");
const CryptoOffer = require("../models/CryptoOffer");
const CryptoOrder = require("../models/CryptoOrder");
const { FINAL_STATUSES } = require("../models/CryptoOrder");
const { OFFER_TYPES } = require("../models/CryptoOffer");
const cfg = require("../config/business");
const { quote, CryptoMathError } = require("../utils/cryptoMath");
const { validateAddress, normalizeNetwork } = require("../utils/cryptoAddress");
const { generateCryptoOrderCode } = require("../utils/codes");
const { resolveAccount, listBanks } = require("./paystackService");

class CryptoError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

const clean = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const num = (v) => (v === "" || v == null ? NaN : Number(v));

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

async function getSettings() {
  return (
    (await CryptoHubSettings.findOne({ key: "hub" })) ||
    (await CryptoHubSettings.findOneAndUpdate({ key: "hub" }, { $setOnInsert: { key: "hub" } }, { upsert: true, new: true }))
  );
}

function sanitizeSettings(body, current) {
  const out = {};
  if (body.enabled !== undefined) out.enabled = body.enabled === true || body.enabled === "true";
  if (body.instructions !== undefined) out.instructions = clean(body.instructions, 800);
  if (body.bankAccounts !== undefined) {
    if (!Array.isArray(body.bankAccounts) || body.bankAccounts.length > 5) throw new CryptoError("Add up to 5 collection accounts.");
    out.bankAccounts = body.bankAccounts.map((a, i) => {
      const accountNumber = String(a?.accountNumber ?? "").replace(/\s/g, "");
      if (!/^\d{10}$/.test(accountNumber)) throw new CryptoError(`Account ${i + 1}: enter the 10-digit account number.`);
      const bankName = clean(a?.bankName, 80);
      const accountName = clean(a?.accountName, 120);
      if (!bankName || !accountName) throw new CryptoError(`Account ${i + 1}: enter the bank and the account name.`);
      const keep = (current?.bankAccounts || []).find((x) => x.id === a?.id);
      return { id: keep?.id || `ba_${crypto.randomBytes(5).toString("hex")}`, bankName, accountNumber, accountName, isActive: a?.isActive === undefined ? true : a.isActive === true || a.isActive === "true" };
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Offers
// ---------------------------------------------------------------------------

function sanitizeOffer(body, current = null) {
  const merged = { ...(current ? current.toObject?.() ?? current : {}), ...body };
  const type = merged.type;
  if (!OFFER_TYPES.includes(type)) throw new CryptoError("Choose buy, sell or swap.");

  // Fields sent in this request win over what is already stored.
  const symbol = clean(body.tokenSymbol ?? body.token?.symbol ?? merged.token?.symbol, 12).toUpperCase();
  if (!symbol) throw new CryptoError("Enter the token symbol, e.g. USDT.");
  const network = normalizeNetwork(merged.network);
  if (!network) throw new CryptoError("Enter the network, e.g. TRC20.");

  const rate = num(merged.rate);
  if (!Number.isFinite(rate) || rate <= 0) throw new CryptoError("Enter a rate greater than zero.");

  const out = {
    type,
    token: { symbol, name: clean(body.tokenName ?? body.token?.name ?? merged.token?.name, 60) },
    network,
    rate,
    minAmount: Math.max(0, Number.isFinite(num(merged.minAmount)) ? num(merged.minAmount) : 0),
    maxAmount: Math.max(0, Number.isFinite(num(merged.maxAmount)) ? num(merged.maxAmount) : 0),
    txTimeMins: Math.min(1440, Math.max(1, Math.round(Number.isFinite(num(merged.txTimeMins)) ? num(merged.txTimeMins) : 15))),
    note: clean(merged.note, 300),
    isActive: merged.isActive === undefined ? true : merged.isActive === true || merged.isActive === "true",
    sortOrder: Math.round(Number.isFinite(num(merged.sortOrder)) ? num(merged.sortOrder) : 0),
  };
  if (out.maxAmount && out.maxAmount < out.minAmount) throw new CryptoError("The maximum can't be below the minimum.");

  if (type === "sell" || type === "swap") {
    try {
      out.depositAddress = validateAddress(network, merged.depositAddress);
    } catch (err) {
      throw new CryptoError(`Deposit address: ${err.message}`);
    }
    out.depositMemo = clean(merged.depositMemo, 60);
  } else {
    out.depositAddress = "";
    out.depositMemo = "";
  }

  if (type === "swap") {
    const toSymbol = clean(body.toTokenSymbol ?? body.toToken?.symbol ?? merged.toToken?.symbol, 12).toUpperCase();
    const toNetwork = normalizeNetwork(merged.toNetwork);
    if (!toSymbol || !toNetwork) throw new CryptoError("A swap needs the token and network the customer receives.");
    if (toSymbol === symbol && toNetwork === network) throw new CryptoError("A swap needs two different tokens or networks.");
    out.toToken = { symbol: toSymbol, name: clean(body.toTokenName ?? body.toToken?.name ?? merged.toToken?.name, 60) };
    out.toNetwork = toNetwork;
  } else {
    out.toToken = undefined;
    out.toNetwork = undefined;
  }
  return out;
}

/** What customers may see about an offer. The deposit address is revealed only on an order. */
const toPublicOffer = (o) => ({
  _id: o._id,
  type: o.type,
  token: o.token,
  network: o.network,
  toToken: o.toToken,
  toNetwork: o.toNetwork,
  rate: o.rate,
  minAmount: o.minAmount,
  maxAmount: o.maxAmount,
  txTimeMins: o.txTimeMins,
  note: o.note,
});

async function getPublicHub() {
  const settings = await getSettings();
  const offers = await CryptoOffer.find({ isActive: true }).sort({ sortOrder: 1, createdAt: 1 }).lean();
  const hasBank = settings.bankAccounts.some((a) => a.isActive);
  return {
    enabled: settings.enabled,
    instructions: settings.instructions,
    rateLockMins: cfg.CRYPTO_RATE_LOCK_MINS,
    // "buy" needs a bank account to collect naira; without one it can't be offered.
    offers: offers.filter((o) => o.type !== "buy" || hasBank).map(toPublicOffer),
  };
}

// ---------------------------------------------------------------------------
// Orders (customer)
// ---------------------------------------------------------------------------

const effectiveStatus = (o) => (o.status === "awaiting_customer" && new Date(o.expiresAt) <= new Date() ? "expired" : o.status);

const toCustomerView = (o) => ({
  _id: o._id,
  code: o.code,
  type: o.type,
  token: o.token,
  network: o.network,
  toToken: o.toToken,
  toNetwork: o.toNetwork,
  rate: o.rate,
  amountToken: o.amountToken,
  amountNgn: o.amountNgn,
  receiveAmount: o.receiveAmount,
  receiveUnit: o.receiveUnit,
  txTimeMins: o.txTimeMins,
  instructions: o.instructions,
  payout: o.payout,
  proof: o.proof,
  status: effectiveStatus(o),
  expiresAt: o.expiresAt,
  payoutReference: o.status === "completed" ? o.payoutReference : undefined,
  rejectReason: o.rejectReason,
  statusHistory: (o.statusHistory || []).map((h) => ({ status: h.status, changedAt: h.changedAt, note: h.by === "admin" ? undefined : h.note })),
  createdAt: o.createdAt,
  completedAt: o.completedAt,
});

const toAdminView = (o, customer) => ({
  ...toCustomerView(o),
  adminNote: o.adminNote,
  payoutReference: o.payoutReference,
  customer: customer ? { _id: customer._id, name: customer.name, phone: customer.phone, email: customer.email } : o.customer,
});

async function openOrdersFor(customerId) {
  return CryptoOrder.countDocuments({
    customer: customerId,
    $or: [{ status: { $in: ["submitted", "processing"] } }, { status: "awaiting_customer", expiresAt: { $gt: new Date() } }],
  });
}

async function bankNameFor(bankCode) {
  try {
    const banks = await listBanks();
    return banks.find((b) => b.code === String(bankCode))?.name || "";
  } catch {
    return "";
  }
}

async function createOrder({ customer, offerId, amount, amountIn, walletAddress, walletMemo, bankCode, accountNumber }) {
  const settings = await getSettings();
  if (!settings.enabled) throw new CryptoError("The Crypto Hub is paused right now. Please try again later.", 503);
  if (!mongoose.isValidObjectId(offerId)) throw new CryptoError("That offer isn't available.", 404);
  const offer = await CryptoOffer.findOne({ _id: offerId, isActive: true });
  if (!offer) throw new CryptoError("That offer isn't available.", 404);

  let q;
  try {
    q = quote({ type: offer.type, rate: offer.rate, amount, amountIn });
  } catch (err) {
    if (err instanceof CryptoMathError) throw new CryptoError(err.message);
    throw err;
  }
  if (offer.minAmount && q.amountToken < offer.minAmount) throw new CryptoError(`The minimum is ${offer.minAmount} ${offer.token.symbol}.`);
  if (offer.maxAmount && q.amountToken > offer.maxAmount) throw new CryptoError(`The maximum is ${offer.maxAmount} ${offer.token.symbol}.`);

  if ((await openOrdersFor(customer._id)) >= cfg.CRYPTO_MAX_OPEN_ORDERS_PER_USER) {
    throw new CryptoError("You have several open crypto orders. Please finish or cancel one first.", 409);
  }

  const order = {
    customer: customer._id,
    offer: offer._id,
    type: offer.type,
    token: { symbol: offer.token.symbol, name: offer.token.name },
    network: offer.network,
    toToken: offer.toToken ? { symbol: offer.toToken.symbol, name: offer.toToken.name } : undefined,
    toNetwork: offer.toNetwork,
    rate: offer.rate,
    amountToken: q.amountToken,
    amountNgn: q.amountNgn,
    receiveAmount: q.receiveAmount,
    txTimeMins: offer.txTimeMins,
  };

  if (offer.type === "buy") {
    const account = settings.bankAccounts.find((a) => a.isActive);
    if (!account) throw new CryptoError("Buying isn't available right now. Please try again later.", 503);
    order.instructions = { kind: "pay_bank", bankName: account.bankName, accountNumber: account.accountNumber, accountName: account.accountName };
    order.receiveUnit = offer.token.symbol;
    order.payout = { walletAddress: walletOrThrow(offer.network, walletAddress), walletMemo: clean(walletMemo, 60) || undefined, network: offer.network };
  } else if (offer.type === "sell") {
    order.instructions = { kind: "send_crypto", depositAddress: offer.depositAddress, depositMemo: offer.depositMemo || undefined, network: offer.network };
    order.receiveUnit = "NGN";
    order.payout = await bankPayout(bankCode, accountNumber);
  } else {
    order.instructions = { kind: "send_crypto", depositAddress: offer.depositAddress, depositMemo: offer.depositMemo || undefined, network: offer.network };
    order.receiveUnit = offer.toToken.symbol;
    order.payout = { walletAddress: walletOrThrow(offer.toNetwork, walletAddress), walletMemo: clean(walletMemo, 60) || undefined, network: offer.toNetwork };
  }

  const now = new Date();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await CryptoOrder.create({
        ...order,
        code: generateCryptoOrderCode(),
        expiresAt: new Date(now.getTime() + cfg.CRYPTO_RATE_LOCK_MINS * 60000),
        statusHistory: [{ status: "awaiting_customer", by: "customer", changedAt: now }],
      });
    } catch (err) {
      if (err.code !== 11000) throw err;
    }
  }
  throw new CryptoError("Could not create the order. Please try again.", 500);
}

function walletOrThrow(network, address) {
  try {
    return validateAddress(network, address);
  } catch (err) {
    throw new CryptoError(err.message);
  }
}

/** The naira account is always verified with the bank, never taken from what was typed. */
async function bankPayout(bankCode, accountNumber) {
  const acct = String(accountNumber ?? "").replace(/\s/g, "");
  if (!bankCode || !/^\d{10}$/.test(acct)) throw new CryptoError("Choose your bank and enter your 10-digit account number.");
  let holder;
  try {
    holder = await resolveAccount(acct, String(bankCode));
  } catch (err) {
    throw new CryptoError(err.message || "Couldn't verify that bank account.");
  }
  return { bankCode: String(bankCode), bankName: await bankNameFor(bankCode), accountNumber: acct, accountName: holder.accountName };
}

async function submitProof({ customerId, orderId, reference, txHash, note }) {
  const order = await findOwn(customerId, orderId);
  if (effectiveStatus(order) === "expired") throw new CryptoError("This order has expired. If you already paid, contact support with your order code.", 409);
  if (order.status !== "awaiting_customer") throw new CryptoError("This order has already been submitted.", 409);

  const proof = { note: clean(note, 300) || undefined, submittedAt: new Date() };
  if (order.type === "buy") {
    proof.reference = clean(reference, 120);
    if (proof.reference.length < 3) throw new CryptoError("Enter the transfer reference or the name the payment was sent from.");
  } else {
    proof.txHash = clean(txHash, 200);
    if (proof.txHash.length < 10) throw new CryptoError("Paste the transaction hash (TxID) of what you sent.");
    // A hash can only back one order, otherwise one payment could be claimed twice.
    const used = await CryptoOrder.exists({ _id: { $ne: order._id }, "proof.txHash": proof.txHash });
    if (used) throw new CryptoError("That transaction hash has already been used on another order.", 409);
  }
  order.proof = proof;
  order.pushStatus("submitted", "customer");
  await order.save();
  return order;
}

async function cancelOrder({ customerId, orderId }) {
  const order = await findOwn(customerId, orderId);
  if (order.status !== "awaiting_customer") throw new CryptoError("This order can't be cancelled any more. If you've already paid, contact support.", 409);
  order.pushStatus("cancelled", "customer");
  await order.save();
  return order;
}

async function findOwn(customerId, orderId) {
  if (!mongoose.isValidObjectId(orderId)) throw new CryptoError("Order not found.", 404);
  const order = await CryptoOrder.findOne({ _id: orderId, customer: customerId });
  if (!order) throw new CryptoError("Order not found.", 404);
  return order;
}

// ---------------------------------------------------------------------------
// Orders (admin)
// ---------------------------------------------------------------------------

const ADMIN_TRANSITIONS = {
  awaiting_customer: ["processing", "rejected", "cancelled"],
  expired: ["processing", "rejected", "cancelled"], // a late payment can still be honoured by hand
  submitted: ["processing", "completed", "rejected"],
  processing: ["completed", "rejected"],
};

async function adminUpdateOrder({ orderId, status, payoutReference, note, rejectReason, adminId }) {
  if (!mongoose.isValidObjectId(orderId)) throw new CryptoError("Order not found.", 404);
  const order = await CryptoOrder.findById(orderId);
  if (!order) throw new CryptoError("Order not found.", 404);
  if (FINAL_STATUSES.includes(order.status)) throw new CryptoError(`This order is already ${order.status}.`, 409);

  if (note !== undefined) order.adminNote = clean(note, 500);
  if (status && status !== order.status) {
    const from = order.status;
    if (!(ADMIN_TRANSITIONS[from] || []).includes(status)) throw new CryptoError(`A ${from.replace("_", " ")} order can't be marked ${status}.`);
    if (status === "completed") {
      const ref = clean(payoutReference, 200);
      if (ref.length < 3) throw new CryptoError("Add the payout reference (transaction hash or bank reference) before completing.");
      order.payoutReference = ref;
      order.completedAt = new Date();
    }
    if (status === "rejected") {
      order.rejectReason = clean(rejectReason, 300);
      if (!order.rejectReason) throw new CryptoError("Give the customer a reason for rejecting this order.");
    }
    order.pushStatus(status, "admin", clean(rejectReason, 300) || undefined);
    order.handledBy = adminId;
  }
  await order.save();
  return order;
}

/** Orders nobody acted on in time read as expired without waiting for this; it just tidies the stored status. */
async function sweepCryptoOrders(now = new Date()) {
  const r = await CryptoOrder.updateMany(
    { status: "awaiting_customer", expiresAt: { $lte: now } },
    { $set: { status: "expired" }, $push: { statusHistory: { status: "expired", by: "system", changedAt: now } } },
  );
  return { expired: r.modifiedCount ?? 0 };
}

module.exports = {
  CryptoError,
  getSettings,
  sanitizeSettings,
  sanitizeOffer,
  toPublicOffer,
  getPublicHub,
  createOrder,
  submitProof,
  cancelOrder,
  adminUpdateOrder,
  sweepCryptoOrders,
  effectiveStatus,
  toCustomerView,
  toAdminView,
  ADMIN_TRANSITIONS,
};
