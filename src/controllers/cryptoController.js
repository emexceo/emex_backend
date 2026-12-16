const asyncHandler = require("express-async-handler");
const mongoose = require("mongoose");
const CryptoOffer = require("../models/CryptoOffer");
const CryptoOrder = require("../models/CryptoOrder");
const User = require("../models/User");
const svc = require("../services/cryptoService");
const { knownNetworks } = require("../utils/cryptoAddress");

const wrap = (res, err) => {
  if (err instanceof svc.CryptoError) res.status(err.statusCode);
  return err;
};

// ---- customer ---------------------------------------------------------------

// @route GET /api/crypto/hub   (public)
const hub = asyncHandler(async (_req, res) => {
  res.json({ success: true, data: { ...(await svc.getPublicHub()), networks: knownNetworks() } });
});

// @route POST /api/crypto/orders
const createOrder = asyncHandler(async (req, res) => {
  try {
    const o = await svc.createOrder({ customer: req.user, ...req.body });
    res.status(201).json({ success: true, data: svc.toCustomerView(o) });
  } catch (err) {
    throw wrap(res, err);
  }
});

// @route GET /api/crypto/orders/mine
const mine = asyncHandler(async (req, res) => {
  const list = await CryptoOrder.find({ customer: req.user._id }).sort({ createdAt: -1 }).limit(50).lean();
  res.json({ success: true, data: list.map(svc.toCustomerView) });
});

// @route GET /api/crypto/orders/:id
const getOne = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(404);
    throw new Error("Order not found.");
  }
  const o = await CryptoOrder.findOne({ _id: req.params.id, customer: req.user._id }).lean();
  if (!o) {
    res.status(404);
    throw new Error("Order not found.");
  }
  res.json({ success: true, data: svc.toCustomerView(o) });
});

// @route POST /api/crypto/orders/:id/submit
const submit = asyncHandler(async (req, res) => {
  try {
    const o = await svc.submitProof({ customerId: req.user._id, orderId: req.params.id, ...req.body });
    res.json({ success: true, data: svc.toCustomerView(o) });
  } catch (err) {
    throw wrap(res, err);
  }
});

// @route POST /api/crypto/orders/:id/cancel
const cancel = asyncHandler(async (req, res) => {
  try {
    const o = await svc.cancelOrder({ customerId: req.user._id, orderId: req.params.id });
    res.json({ success: true, data: svc.toCustomerView(o) });
  } catch (err) {
    throw wrap(res, err);
  }
});

// ---- admin (superadmin, finance) --------------------------------------------

// @route GET /api/admin/crypto/settings
const getSettings = asyncHandler(async (_req, res) => {
  res.json({ success: true, data: await svc.getSettings() });
});

// @route PUT /api/admin/crypto/settings
const updateSettings = asyncHandler(async (req, res) => {
  try {
    const current = await svc.getSettings();
    const next = svc.sanitizeSettings(req.body || {}, current);
    Object.assign(current, next);
    await current.save();
    res.json({ success: true, data: current });
  } catch (err) {
    throw wrap(res, err);
  }
});

// @route GET /api/admin/crypto/offers
const listOffers = asyncHandler(async (_req, res) => {
  res.json({ success: true, data: await CryptoOffer.find().sort({ sortOrder: 1, createdAt: 1 }).lean() });
});

// @route POST /api/admin/crypto/offers
const createOffer = asyncHandler(async (req, res) => {
  try {
    const offer = await CryptoOffer.create(svc.sanitizeOffer(req.body || {}));
    res.status(201).json({ success: true, data: offer });
  } catch (err) {
    throw wrap(res, err);
  }
});

// @route PUT /api/admin/crypto/offers/:id
const updateOffer = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(404);
    throw new Error("Offer not found.");
  }
  const offer = await CryptoOffer.findById(req.params.id);
  if (!offer) {
    res.status(404);
    throw new Error("Offer not found.");
  }
  try {
    // The type of an offer can't change: orders and customers rely on it.
    const next = svc.sanitizeOffer({ ...req.body, type: offer.type }, offer);
    offer.set(next);
    await offer.save();
    res.json({ success: true, data: offer });
  } catch (err) {
    throw wrap(res, err);
  }
});

// @route DELETE /api/admin/crypto/offers/:id   (orders keep their own copy of the terms)
const deleteOffer = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(404);
    throw new Error("Offer not found.");
  }
  await CryptoOffer.findByIdAndDelete(req.params.id);
  res.json({ success: true, data: {} });
});

// @route GET /api/admin/crypto/orders?status=
const adminOrders = asyncHandler(async (req, res) => {
  const filter = {};
  if (req.query.status && req.query.status !== "all") filter.status = String(req.query.status);
  const list = await CryptoOrder.find(filter).sort({ createdAt: -1 }).limit(200).populate("customer", "name phone email").lean();
  res.json({ success: true, data: list.map((o) => svc.toAdminView(o, o.customer)) });
});

// @route PATCH /api/admin/crypto/orders/:id   body: { status?, payoutReference?, note?, rejectReason? }
const adminUpdateOrder = asyncHandler(async (req, res) => {
  try {
    const o = await svc.adminUpdateOrder({ orderId: req.params.id, adminId: req.user._id, ...req.body });
    const customer = await User.findById(o.customer).select("name phone email").lean();
    res.json({ success: true, data: svc.toAdminView(o, customer) });
  } catch (err) {
    throw wrap(res, err);
  }
});

module.exports = { hub, createOrder, mine, getOne, submit, cancel, getSettings, updateSettings, listOffers, createOffer, updateOffer, deleteOffer, adminOrders, adminUpdateOrder };
