const asyncHandler = require("express-async-handler");
const mongoose = require("mongoose");
const Booking = require("../models/Booking");
const Service = require("../models/Service");
const Vendor = require("../models/Vendor");
const { ACTIVE_BOOKING_STATUSES, BOOKING_STATUSES } = require("../models/Booking");
const rulesLib = require("../config/serviceRules");
const {
  BookingError,
  getAvailability,
  loadRules,
  buildQuote,
  publicQuote,
  paymentInit,
  confirmBookingWithPaystack,
  createBooking,
  vendorAdvance,
  customerCancel,
  localDateStr,
  localToDate,
  settingsOf,
  toCustomerView,
  toVendorView,
} = require("../services/bookingService");

const withStatus = (res, err, fallback = 400) => {
  res.status(err.statusCode || fallback);
  return err;
};

async function loadVendorAndService(res, vendorId, serviceId) {
  if (!mongoose.isValidObjectId(vendorId) || !mongoose.isValidObjectId(serviceId)) {
    res.status(404);
    throw new Error("Service not found");
  }
  const [vendor, service] = await Promise.all([Vendor.findById(vendorId), Service.findOne({ _id: serviceId, vendor: vendorId })]);
  if (!vendor || !service) {
    res.status(404);
    throw new Error("Service not found");
  }
  return { vendor, service };
}

// @desc   Free and taken start times for one service on one day (public)
// @route  GET /api/bookings/availability?vendorId=&serviceId=&date=YYYY-MM-DD
const availability = asyncHandler(async (req, res) => {
  const { vendorId, serviceId, date } = req.query;
  const { vendor, service } = await loadVendorAndService(res, vendorId, serviceId);
  if (vendor.offering === "products") {
    res.status(409);
    throw new Error("This store doesn't take bookings.");
  }
  if (service.soldOut) {
    res.status(409);
    throw new Error("That service isn't available right now.");
  }
  try {
    // A home visit can need more notice than an in-store booking.
    const rules = await loadRules(vendor);
    const modes = rulesLib.allowedModes(vendor.type, rules, service);
    const picked = modes.find((m) => m.mode === req.query.mode) || modes[0];
    const result = await getAvailability({ vendor, service, dateStr: String(date || ""), extraNoticeMins: picked.extraNoticeMins || 0 });
    res.json({
      success: true,
      data: { ...result, durationMins: service.durationMins, autoConfirm: settingsOf(vendor).autoConfirm },
    });
  } catch (err) {
    if (err instanceof BookingError) throw withStatus(res, err);
    throw err;
  }
});

// @desc   Price a booking before the customer commits: the ways to receive it,
//         membership status, and the exact total
// @route  POST /api/bookings/quote   body: { vendorId, serviceId, mode? }
const quote = asyncHandler(async (req, res) => {
  const { vendorId, serviceId, mode } = req.body;
  const { vendor, service } = await loadVendorAndService(res, vendorId, serviceId);
  try {
    const q = await buildQuote({ customer: req.user, vendor, service, mode });
    res.json({ success: true, data: publicQuote(q) });
  } catch (err) {
    if (err instanceof BookingError) throw withStatus(res, err);
    throw err;
  }
});

// @desc   Book a service. When payment is due the booking is created
//         `awaiting_payment` and `payment` tells the client how to pay.
// @route  POST /api/bookings
const create = asyncHandler(async (req, res) => {
  const { vendorId, serviceId, startsAt, partySize, contactName, contactPhone, note, mode, address, agreedToHouseRules } = req.body;
  const { vendor, service } = await loadVendorAndService(res, vendorId, serviceId);
  try {
    const booking = await createBooking({
      customer: req.user,
      vendor,
      service,
      startsAt,
      partySize,
      contactName: contactName || req.user.name,
      contactPhone: contactPhone || req.user.phone,
      note,
      mode,
      address,
      agreedToHouseRules,
    });
    res.status(201).json({ success: true, data: toCustomerView(booking), payment: paymentInit(booking, req.user) });
  } catch (err) {
    if (err instanceof BookingError) throw withStatus(res, err);
    throw err;
  }
});

// @desc   Resume paying for a booking that is still holding its slot
// @route  POST /api/bookings/:id/pay
const pay = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(404);
    throw new Error("Booking not found.");
  }
  const booking = await Booking.findOne({ _id: req.params.id, customer: req.user._id });
  if (!booking) {
    res.status(404);
    throw new Error("Booking not found.");
  }
  const init = booking.holdExpiresAt && booking.holdExpiresAt > new Date() ? paymentInit(booking, req.user) : null;
  if (!init) {
    res.status(409);
    throw new Error("The payment window for this booking has ended. Please book again.");
  }
  res.json({ success: true, data: toCustomerView(booking), payment: init });
});

// @desc   After paying: ask Paystack and move the booking on
// @route  POST /api/bookings/:id/confirm
const confirm = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(404);
    throw new Error("Booking not found.");
  }
  const booking = await Booking.findOne({ _id: req.params.id, customer: req.user._id });
  if (!booking) {
    res.status(404);
    throw new Error("Booking not found.");
  }
  try {
    const updated = await confirmBookingWithPaystack(booking);
    res.json({ success: true, data: toCustomerView(updated) });
  } catch (err) {
    if (err instanceof BookingError) throw withStatus(res, err);
    throw err;
  }
});

// @desc   The customer's own bookings
// @route  GET /api/bookings/mine?scope=upcoming|past
const mine = asyncHandler(async (req, res) => {
  const upcoming = req.query.scope !== "past";
  const now = new Date();
  // Live = confirmed/pending and not over, or unpaid but still holding its slot.
  const live = [{ status: { $in: ACTIVE_BOOKING_STATUSES }, endsAt: { $gte: now } }, { status: "awaiting_payment", holdExpiresAt: { $gt: now } }];
  const filter = upcoming ? { customer: req.user._id, $or: live } : { customer: req.user._id, $nor: live };
  const list = await Booking.find(filter)
    .sort(upcoming ? { startsAt: 1 } : { startsAt: -1 })
    .limit(upcoming ? 100 : 50)
    .populate("vendor", "businessName address whatsappNumber contactPhone profileImage")
    .lean();
  res.json({
    success: true,
    data: list.map((b) => ({ ...toCustomerView(b), vendor: b.vendor?._id, store: b.vendor || null })),
  });
});

// @desc   Customer cancels their booking
// @route  PATCH /api/bookings/:id/cancel
const cancel = asyncHandler(async (req, res) => {
  try {
    const booking = await customerCancel({ customerId: req.user._id, bookingId: req.params.id, reason: req.body?.reason });
    res.json({ success: true, data: toCustomerView(booking) });
  } catch (err) {
    if (err instanceof BookingError) throw withStatus(res, err);
    throw err;
  }
});

async function ownVendorId(req, res) {
  const vendor = await Vendor.findOne({ owner: req.user._id }).select("_id").lean();
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor profile not found");
  }
  return vendor._id;
}

// @desc   The store's bookings. ?status=pending|confirmed|...  ?date=YYYY-MM-DD  ?scope=upcoming|past
// @route  GET /api/bookings/vendor
const vendorList = asyncHandler(async (req, res) => {
  const vendorId = await ownVendorId(req, res);
  const { status, date, scope } = req.query;
  // Bookings nobody has paid for yet (or never paid for) are not the store's business.
  const filter = { vendor: vendorId, status: { $ne: "awaiting_payment" }, $nor: [{ status: "expired", "payment.status": "pending" }] };

  if (status) {
    if (!BOOKING_STATUSES.includes(status)) {
      res.status(400);
      throw new Error("Unknown status");
    }
    filter.status = status === "awaiting_payment" ? "__none__" : status;
  }
  if (date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) {
      res.status(400);
      throw new Error("Date must look like 2026-11-09");
    }
    filter.startsAt = { $gte: localToDate(date, 0), $lt: localToDate(date, 24 * 60) };
  } else if (scope === "past") {
    filter.startsAt = { $lt: new Date() };
  } else if (scope === "upcoming") {
    filter.endsAt = { $gte: new Date() };
  }

  const list = await Booking.find(filter)
    .sort(scope === "past" ? { startsAt: -1 } : { startsAt: 1 })
    .limit(200)
    .lean();
  res.json({ success: true, data: list.map(toVendorView) });
});

// @desc   Counts for the dashboard header
// @route  GET /api/bookings/vendor/summary
const vendorSummary = asyncHandler(async (req, res) => {
  const vendorId = await ownVendorId(req, res);
  const now = new Date();
  const today = localDateStr(now);
  const dayStart = localToDate(today, 0);
  const dayEnd = localToDate(today, 24 * 60);

  const [pending, todayCount, upcoming, completed] = await Promise.all([
    Booking.countDocuments({ vendor: vendorId, status: "pending", endsAt: { $gte: now } }),
    Booking.countDocuments({ vendor: vendorId, status: { $in: ACTIVE_BOOKING_STATUSES }, startsAt: { $gte: dayStart, $lt: dayEnd } }),
    Booking.countDocuments({ vendor: vendorId, status: { $in: ACTIVE_BOOKING_STATUSES }, endsAt: { $gte: now } }),
    Booking.countDocuments({ vendor: vendorId, status: "completed" }),
  ]);
  res.json({ success: true, data: { pending, today: todayCount, upcoming, completed } });
});

// @desc   Store confirms / declines / completes / cancels / marks a no-show
// @route  PATCH /api/bookings/:id/status   body: { status, reason? }
const vendorSetStatus = asyncHandler(async (req, res) => {
  const vendorId = await ownVendorId(req, res);
  try {
    const booking = await vendorAdvance({
      vendorId,
      bookingId: req.params.id,
      status: req.body?.status,
      reason: req.body?.reason,
    });
    res.json({ success: true, data: toVendorView(booking) });
  } catch (err) {
    if (err instanceof BookingError) throw withStatus(res, err);
    throw err;
  }
});

module.exports = { availability, quote, create, pay, confirm, mine, cancel, vendorList, vendorSummary, vendorSetStatus };
