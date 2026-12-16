const asyncHandler = require("express-async-handler");
const mongoose = require("mongoose");
const Membership = require("../models/Membership");
const Vendor = require("../models/Vendor");
const { BookingError } = require("../services/bookingService");
const svc = require("../services/membershipService");

const withStatus = (res, err, fallback = 400) => {
  res.status(err.statusCode || fallback);
  return err;
};

// @desc   Buy a membership plan
// @route  POST /api/memberships   body: { vendorId, planId }
const buy = asyncHandler(async (req, res) => {
  try {
    const { membership, payment } = await svc.createMembership({ customer: req.user, vendorId: req.body.vendorId, planId: req.body.planId });
    res.status(201).json({ success: true, data: svc.toCustomerView(membership), payment });
  } catch (err) {
    if (err instanceof BookingError) throw withStatus(res, err);
    throw err;
  }
});

// @desc   After paying: ask Paystack and activate the membership
// @route  POST /api/memberships/:id/confirm
const confirm = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(404);
    throw new Error("Membership not found.");
  }
  const membership = await Membership.findOne({ _id: req.params.id, customer: req.user._id });
  if (!membership) {
    res.status(404);
    throw new Error("Membership not found.");
  }
  try {
    res.json({ success: true, data: svc.toCustomerView(await svc.confirmMembershipWithPaystack(membership)) });
  } catch (err) {
    if (err instanceof BookingError) throw withStatus(res, err);
    throw err;
  }
});

// @desc   The customer's memberships (paid ones only)
// @route  GET /api/memberships/mine
const mine = asyncHandler(async (req, res) => {
  const list = await Membership.find({ customer: req.user._id, "payment.status": { $ne: "pending" } })
    .sort({ endsAt: -1 })
    .limit(50)
    .lean();
  res.json({ success: true, data: list.map(svc.toCustomerView) });
});

// @desc   The store's members
// @route  GET /api/memberships/vendor
const vendorList = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findOne({ owner: req.user._id }).select("_id").lean();
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor profile not found");
  }
  const list = await Membership.find({ vendor: vendor._id, "payment.status": { $ne: "pending" } })
    .sort({ endsAt: -1 })
    .limit(200)
    .populate("customer", "name phone")
    .lean();
  res.json({
    success: true,
    data: list.map((m) => ({ ...svc.toVendorView({ ...m, customer: m.customer?._id }), customerName: m.customer?.name, customerPhone: m.customer?.phone })),
  });
});

module.exports = { buy, confirm, mine, vendorList };
