const asyncHandler = require("express-async-handler");
const mongoose = require("mongoose");
const Vendor = require("../models/Vendor");
const VendorRules = require("../models/VendorRules");
const rulesLib = require("../config/serviceRules");
const { loadRules } = require("../services/bookingService");

const ownVendor = async (req, res) => {
  const vendor = await Vendor.findOne({ owner: req.user._id });
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor profile not found");
  }
  return vendor;
};

// @desc   What rule sections exist and which apply to which kind of business
// @route  GET /api/rules/meta
const meta = asyncHandler(async (_req, res) => {
  res.json({ success: true, data: rulesLib.publicMeta() });
});

// @desc   The store's rules (every section that applies to its business type)
// @route  GET /api/rules/mine
const getMine = asyncHandler(async (req, res) => {
  const vendor = await ownVendor(req, res);
  res.json({
    success: true,
    data: { type: vendor.type, offering: vendor.offering, applies: rulesLib.modulesFor(vendor.type), rules: await loadRules(vendor) },
  });
});

// @desc   Save the store's rules. Send only the sections you want to change.
// @route  PUT /api/rules/mine
const updateMine = asyncHandler(async (req, res) => {
  const vendor = await ownVendor(req, res);
  if (vendor.offering === "products") {
    res.status(409);
    throw new Error("Rules are for stores that take bookings. Switch your store to services first.");
  }
  const current = await loadRules(vendor);
  let next;
  try {
    next = rulesLib.sanitizeRules(vendor.type, req.body || {}, current);
  } catch (err) {
    if (err instanceof rulesLib.RulesError) {
      res.status(400);
    }
    throw err;
  }
  // Plan ids already issued must survive an edit, so members keep their plan.
  await VendorRules.findOneAndUpdate({ vendor: vendor._id }, { $set: next }, { upsert: true, new: true, setDefaultsOnInsert: true });
  res.json({ success: true, data: { type: vendor.type, applies: rulesLib.modulesFor(vendor.type), rules: next } });
});

// @desc   A store's rules as customers see them (house rules, policy, plans, home service...)
// @route  GET /api/rules/vendor/:vendorId
const getPublic = asyncHandler(async (req, res) => {
  const { vendorId } = req.params;
  if (!mongoose.isValidObjectId(vendorId)) {
    res.status(404);
    throw new Error("Store not found");
  }
  const vendor = await Vendor.findById(vendorId).select("type offering businessName");
  if (!vendor || vendor.offering === "products") {
    res.status(404);
    throw new Error("Store not found");
  }
  const rules = await loadRules(vendor);
  const out = { ...rules };
  if (out.membership) out.membership = { ...out.membership, plans: out.membership.plans.filter((p) => p.isActive) };
  res.json({ success: true, data: { applies: rulesLib.modulesFor(vendor.type), rules: out } });
});

module.exports = { meta, getMine, updateMine, getPublic };
