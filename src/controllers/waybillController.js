const asyncHandler = require("express-async-handler");
const Rider = require("../models/Rider");
const Waybill = require("../models/Waybill");
const {
  WaybillError,
  quote,
  createWaybill,
  confirmWithPaystack,
  toPublicView,
} = require("../services/waybillService");
const { normalizeCode } = require("../utils/codes");

const withStatus = (res, err, fallback = 400) => {
  res.status(err.statusCode || fallback);
  return err;
};

// What a rider's page shows publicly. Phone only if the rider opted in.
function toPublicRider(rider) {
  return {
    publicCode: rider.publicCode,
    name: rider.user?.name || null,
    vehicleType: rider.vehicleType,
    licensePlate: rider.licensePlate || null,
    bio: rider.bio || null,
    phone: rider.showPhone ? rider.user?.phone || null : null,
    rating: rider.rating || 0,
    numDeliveries: rider.numDeliveries || 0,
    avgDeliveryMinutes: rider.avgDeliveryMinutes ?? null,
    isOnline: !!rider.isAvailable,
    acceptingWaybills: !!rider.acceptingWaybills,
    memberSince: rider.createdAt,
  };
}

// @desc   A rider's public page
// @route  GET /api/public/riders/:code
// @access Public
const getPublicRider = asyncHandler(async (req, res) => {
  const rider = await Rider.findOne({ publicCode: normalizeCode(req.params.code), isApproved: true })
    .populate("user", "name phone")
    .lean();
  if (!rider) {
    res.status(404);
    throw new Error("We couldn't find that rider.");
  }
  res.json({ success: true, data: toPublicRider(rider) });
});

// @desc   Price a waybill before the client commits
// @route  POST /api/waybills/quote
// @access Public
const quoteWaybill = asyncHandler(async (req, res) => {
  try {
    const { riderCode, pickup, dropoff, size } = req.body;
    const rider = await Rider.findOne({ publicCode: normalizeCode(riderCode), isApproved: true }).select("_id acceptingWaybills");
    if (!rider) throw new WaybillError("We couldn't find that rider.", 404);
    res.json({ success: true, data: await quote({ pickup, dropoff, size }) });
  } catch (err) {
    if (err instanceof WaybillError) throw withStatus(res, err);
    throw err;
  }
});

// @desc   Submit a waybill. Returns the fee and the Paystack reference to pay with.
// @route  POST /api/waybills
// @access Public
const submitWaybill = asyncHandler(async (req, res) => {
  try {
    const waybill = await createWaybill(req.body);
    res.status(201).json({
      success: true,
      data: {
        waybillId: waybill.waybillId,
        reference: waybill.payment.reference,
        fee: waybill.fee,
        amountKobo: Math.round(waybill.fee * 100),
        distanceKm: waybill.distanceKm,
        email: waybill.sender.email,
      },
    });
  } catch (err) {
    if (err instanceof WaybillError) throw withStatus(res, err);
    throw err;
  }
});

// @desc   Confirm payment after Paystack's popup closes. Checks with Paystack itself.
// @route  POST /api/waybills/:waybillId/confirm
// @access Public
const confirmWaybill = asyncHandler(async (req, res) => {
  const waybill = await Waybill.findOne({ waybillId: normalizeCode(req.params.waybillId) });
  if (!waybill) {
    res.status(404);
    throw new Error("Waybill not found.");
  }
  try {
    const confirmed = await confirmWithPaystack(waybill);
    const rider = await Rider.findById(confirmed.rider).populate("user", "name phone").lean();
    res.json({ success: true, data: toPublicView(confirmed, rider) });
  } catch (err) {
    if (err instanceof WaybillError) throw withStatus(res, err);
    throw err;
  }
});

// @desc   Track a waybill by its id
// @route  GET /api/waybills/:waybillId
// @access Public (the id is the secret: ~50 bits, and the route is rate limited)
const trackWaybill = asyncHandler(async (req, res) => {
  const waybill = await Waybill.findOne({ waybillId: normalizeCode(req.params.waybillId) }).lean();
  // Unpaid drafts aren't real waybills yet.
  if (!waybill || waybill.status === "awaiting_payment") {
    res.status(404);
    throw new Error("We couldn't find a waybill with that ID.");
  }
  const rider = await Rider.findById(waybill.rider).populate("user", "name phone").lean();
  res.json({ success: true, data: toPublicView(waybill, rider) });
});

module.exports = { getPublicRider, quoteWaybill, submitWaybill, confirmWaybill, trackWaybill, toPublicRider };
