const asyncHandler = require("express-async-handler");
const Rider = require("../models/Rider");
const Waybill = require("../models/Waybill");
const {
  WaybillError,
  quote,
  createWaybill,
  confirmWithPaystack,
  cancelUnclaimed,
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
    distanceKm: rider.distanceKm ?? null,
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
    // A rider code is optional: the hub prices waybills for "any rider" too.
    if (String(riderCode || "").trim()) {
      const rider = await Rider.findOne({ publicCode: normalizeCode(riderCode), isApproved: true }).select("_id acceptingWaybills");
      if (!rider) throw new WaybillError("We couldn't find that rider.", 404);
    }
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
    const rider = confirmed.rider ? await Rider.findById(confirmed.rider).populate("user", "name phone").lean() : null;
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
  const rider = waybill.rider ? await Rider.findById(waybill.rider).populate("user", "name phone").lean() : null;
  res.json({ success: true, data: toPublicView(waybill, rider) });
});

// @desc   Find riders who take waybills. Nearest first when a location is given.
// @route  GET /api/public/riders?lat=&lng=&radiusKm=15&vehicle=&online=1
// @access Public
const listPublicRiders = asyncHandler(async (req, res) => {
  const { lat, lng, vehicle, online } = req.query;
  const radiusKm = Math.min(Math.max(Number(req.query.radiusKm) > 0 ? Number(req.query.radiusKm) : 15, 1), 50);
  const match = { isApproved: true, acceptingWaybills: true };
  if (vehicle) match.vehicleType = String(vehicle);
  if (online === "1" || online === "true") match.isAvailable = true;

  const hasCoords = lat !== undefined && lng !== undefined;
  const latNum = Number(lat);
  const lngNum = Number(lng);
  if (hasCoords && (!Number.isFinite(latNum) || !Number.isFinite(lngNum) || Math.abs(latNum) > 90 || Math.abs(lngNum) > 180)) {
    res.status(400);
    throw new Error("lat/lng must be valid coordinates.");
  }

  let riders;
  if (hasCoords) {
    riders = await Rider.aggregate([
      {
        $geoNear: {
          near: { type: "Point", coordinates: [lngNum, latNum] },
          distanceField: "distanceMeters",
          maxDistance: radiusKm * 1000,
          spherical: true,
          query: match,
        },
      },
      { $addFields: { distanceKm: { $round: [{ $divide: ["$distanceMeters", 1000] }, 1] } } },
      { $limit: 30 },
    ]);
  } else {
    riders = await Rider.find(match).sort({ isAvailable: -1, rating: -1, numDeliveries: -1 }).limit(30).lean();
  }
  await Rider.populate(riders, { path: "user", select: "name phone" });

  // Online riders first, then closest (or best rated).
  riders.sort((a, b) => Number(!!b.isAvailable) - Number(!!a.isAvailable) || (a.distanceKm ?? 1e9) - (b.distanceKm ?? 1e9));
  res.json({ success: true, data: riders.map(toPublicRider) });
});

// @desc   Sender cancels a waybill that no rider has taken yet
// @route  POST /api/public/waybills/:waybillId/cancel
// @access Public (the id is the secret)
const cancelWaybill = asyncHandler(async (req, res) => {
  try {
    const w = await cancelUnclaimed(normalizeCode(req.params.waybillId));
    res.json({ success: true, data: toPublicView(w, null) });
  } catch (err) {
    if (err instanceof WaybillError) throw withStatus(res, err);
    throw err;
  }
});

module.exports = {
  getPublicRider,
  listPublicRiders,
  quoteWaybill,
  submitWaybill,
  confirmWaybill,
  trackWaybill,
  cancelWaybill,
  toPublicRider,
};
