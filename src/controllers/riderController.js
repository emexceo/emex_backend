const asyncHandler = require("express-async-handler");
const mongoose = require("mongoose");
const Rider = require("../models/Rider");
const Order = require("../models/Order");
const Waybill = require("../models/Waybill");
const Payout = require("../models/Payout");
const cfg = require("../config/business");
const { advanceRiderOrder, RiderOrderError } = require("../services/riderOrders");
const { advanceWaybill, listOpenWaybills, claimWaybill, WaybillError } = require("../services/waybillService");
const { createPayout, verifyBankAccount, maskBank, PayoutError } = require("../services/payouts");
const { generateRiderCode } = require("../utils/codes");

const ACTIVE_ORDER_STATUSES = ["rider_assigned", "picked_up", "on_the_way"];
const ACTIVE_WAYBILL_STATUSES = ["created", "picked_up", "in_transit"];

const withStatus = (res, err, fallback = 400) => {
  res.status(err.statusCode || fallback);
  return err;
};

// Every route here acts on the logged-in rider's own profile.
async function requireRider(req, res) {
  const rider = await Rider.findOne({ user: req.user._id });
  if (!rider) {
    res.status(404);
    throw new Error("Rider profile not found");
  }
  // Riders created before public pages existed get their code the first time they load.
  if (!rider.publicCode) {
    for (let i = 0; i < 5 && !rider.publicCode; i += 1) {
      try {
        rider.publicCode = generateRiderCode();
        await rider.save();
      } catch (err) {
        rider.publicCode = undefined;
        if (err.code !== 11000) throw err;
      }
    }
  }
  return rider;
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// @desc   Get logged-in rider's profile
// @route  GET /api/riders/me
// @access Private (rider)
const getMyRiderProfile = asyncHandler(async (req, res) => {
  const rider = await requireRider(req, res);
  res.json({
    success: true,
    data: { ...rider.toObject(), name: req.user.name, phone: req.user.phone },
  });
});

// @desc   Go online/offline
// @route  PATCH /api/riders/me/availability
// @access Private (rider)
const setAvailability = asyncHandler(async (req, res) => {
  const rider = await requireRider(req, res);
  rider.isAvailable = req.body.isAvailable === true || req.body.isAvailable === "true";
  await rider.save();
  res.json({ success: true, data: { isAvailable: rider.isAvailable, isApproved: rider.isApproved } });
});

// @desc   Edit the rider's public page settings
// @route  PATCH /api/riders/me/page
// @access Private (rider)
const updatePage = asyncHandler(async (req, res) => {
  const rider = await requireRider(req, res);
  const { acceptingWaybills, showPhone, bio } = req.body;
  if (acceptingWaybills !== undefined) rider.acceptingWaybills = acceptingWaybills === true || acceptingWaybills === "true";
  if (showPhone !== undefined) rider.showPhone = showPhone === true || showPhone === "true";
  if (bio !== undefined) rider.bio = String(bio).trim().slice(0, 280);
  await rider.save();
  res.json({
    success: true,
    data: {
      publicCode: rider.publicCode,
      acceptingWaybills: rider.acceptingWaybills,
      showPhone: rider.showPhone,
      bio: rider.bio || "",
    },
  });
});

// @desc   The rider's dashboard: lifetime stats + wallet + capacity
// @route  GET /api/riders/me/dashboard
// @access Private (rider)
const getRiderDashboard = asyncHandler(async (req, res) => {
  const rider = await requireRider(req, res);

  // Money the rider will earn from jobs that are in progress.
  const [pendingOrders, pendingWaybills, activeWaybills] = await Promise.all([
    Order.aggregate([
      { $match: { rider: rider._id, status: { $in: ACTIVE_ORDER_STATUSES } } },
      { $group: { _id: null, total: { $sum: "$riderPayout" } } },
    ]),
    Waybill.aggregate([
      { $match: { rider: rider._id, status: { $in: ACTIVE_WAYBILL_STATUSES } } },
      { $group: { _id: null, total: { $sum: "$riderPayout" }, count: { $sum: 1 } } },
    ]),
    Waybill.countDocuments({ rider: rider._id, status: { $in: ACTIVE_WAYBILL_STATUSES } }),
  ]);

  res.json({
    success: true,
    data: {
      stats: {
        totalDelivered: rider.numDeliveries,
        totalRevenue: round2(rider.revenue),
        avgDeliveryTimeMinutes: rider.avgDeliveryMinutes,
        rating: rider.rating || 0,
      },
      wallet: {
        balance: round2(rider.balance),
        pending: round2((pendingOrders[0]?.total || 0) + (pendingWaybills[0]?.total || 0)),
        minPayout: cfg.MIN_RIDER_PAYOUT_NGN,
      },
      capacity: {
        active: rider.currentOrders.length,
        max: rider.maxConcurrentOrders,
      },
      waybills: { active: activeWaybills },
      page: {
        publicCode: rider.publicCode,
        acceptingWaybills: rider.acceptingWaybills,
        showPhone: rider.showPhone,
        bio: rider.bio || "",
      },
      isApproved: rider.isApproved,
    },
  });
});

// @desc   Every order currently assigned to this rider
// @route  GET /api/riders/me/orders/active
// @access Private (rider)
const getActiveOrders = asyncHandler(async (req, res) => {
  const rider = await requireRider(req, res);

  // Oldest-assigned first, so the default ordering nudges the rider toward
  // finishing what has waited longest.
  const orders = await Order.find({ rider: rider._id, status: { $in: ACTIVE_ORDER_STATUSES } })
    .sort({ "statusTimestamps.rider_assigned": 1 })
    .populate("vendor", "businessName location address")
    .populate("customer", "name phone")
    .lean();

  res.json({ success: true, data: orders });
});

// @desc   Advance one order (from the rider's queue) to its next status
// @route  PATCH /api/riders/me/orders/:id/status
// @access Private (rider)
const advanceOrderStatus = asyncHandler(async (req, res) => {
  const rider = await requireRider(req, res);
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(404);
    throw new Error("Order not found for this rider");
  }
  try {
    const order = await advanceRiderOrder(rider._id, req.params.id, req.body.status);
    res.json({ success: true, data: order });
  } catch (err) {
    if (err instanceof RiderOrderError) throw withStatus(res, err);
    throw err;
  }
});

// @desc   Waybills sent to this rider from their public page
// @route  GET /api/riders/me/waybills?scope=active|history
// @access Private (rider)
const getMyWaybills = asyncHandler(async (req, res) => {
  const rider = await requireRider(req, res);
  const history = req.query.scope === "history";

  const waybills = await Waybill.find({
    rider: rider._id,
    status: history ? { $in: ["delivered", "cancelled"] } : { $in: ACTIVE_WAYBILL_STATUSES },
  })
    .sort(history ? "-updatedAt" : "createdAt")
    .limit(history ? 50 : 100)
    .lean();

  res.json({ success: true, data: waybills });
});

// @desc   The open board: waybills sent without choosing a rider, waiting for someone to take them
// @route  GET /api/riders/me/waybills/open
// @access Private (rider)
const getOpenWaybills = asyncHandler(async (req, res) => {
  const rider = await requireRider(req, res);
  const rows = rider.isApproved && rider.acceptingWaybills ? await listOpenWaybills(rider) : [];
  res.json({
    success: true,
    data: rows,
    meta: { canClaim: !!(rider.isApproved && rider.acceptingWaybills), isApproved: rider.isApproved, accepting: rider.acceptingWaybills },
  });
});

// @desc   Take a waybill from the open board
// @route  POST /api/riders/me/waybills/:waybillId/claim
// @access Private (rider)
const claimOpenWaybill = asyncHandler(async (req, res) => {
  const rider = await requireRider(req, res);
  try {
    const waybill = await claimWaybill(rider, req.params.waybillId);
    res.json({ success: true, data: waybill });
  } catch (err) {
    if (err instanceof WaybillError) throw withStatus(res, err);
    throw err;
  }
});

// @desc   Move a waybill along: picked_up -> in_transit -> delivered (or cancel before pickup)
// @route  PATCH /api/riders/me/waybills/:waybillId/status
// @access Private (rider)
const advanceWaybillStatus = asyncHandler(async (req, res) => {
  const rider = await requireRider(req, res);
  try {
    const waybill = await advanceWaybill(rider._id, req.params.waybillId, req.body.status);
    res.json({ success: true, data: waybill });
  } catch (err) {
    if (err instanceof WaybillError) throw withStatus(res, err);
    throw err;
  }
});

// @desc   Withdraw from the rider's balance to a bank account
// @route  POST /api/riders/me/payouts   body: { bankCode, accountNumber, amount? }
// @access Private (rider)
const requestPayout = asyncHandler(async (req, res) => {
  const rider = await requireRider(req, res);

  const amount = req.body.amount === undefined ? round2(rider.balance) : Number(req.body.amount);
  if (!Number.isFinite(amount) || amount <= 0 || Math.abs(Math.round(amount * 100) - amount * 100) > 1e-6) {
    res.status(400);
    throw new Error("Enter a valid amount (at most 2 decimal places).");
  }
  if (amount < cfg.MIN_RIDER_PAYOUT_NGN) {
    res.status(400);
    throw new Error(`The minimum payout is ₦${cfg.MIN_RIDER_PAYOUT_NGN.toLocaleString("en-NG")}.`);
  }
  if (amount > rider.balance) {
    res.status(400);
    throw new Error(rider.balance > 0 ? `You can withdraw up to ₦${round2(rider.balance).toLocaleString("en-NG")}.` : "You have no balance to withdraw yet.");
  }

  try {
    const bank = await verifyBankAccount(req.body.bankCode, req.body.accountNumber);
    const payout = await createPayout({
      kind: "rider",
      owner: rider._id,
      amount,
      bank,
      label: `Rider payout ${req.user.name}`,
    });
    const fresh = await Rider.findById(rider._id).select("balance").lean();
    res.status(201).json({
      success: true,
      message:
        payout.status === "completed"
          ? "Payout sent."
          : "Your payout request has been received and is being processed.",
      data: {
        id: payout._id,
        amount: payout.amount,
        status: payout.status,
        bank: maskBank(payout.bank),
        balance: round2(fresh?.balance),
      },
    });
  } catch (err) {
    if (err instanceof PayoutError || err.statusCode) throw withStatus(res, err, 502);
    throw err;
  }
});

// @desc   The rider's payout history
// @route  GET /api/riders/me/payouts
// @access Private (rider)
const getMyPayouts = asyncHandler(async (req, res) => {
  const rider = await requireRider(req, res);
  const payouts = await Payout.find({ rider: rider._id }).sort("-createdAt").limit(20).lean();
  res.json({
    success: true,
    data: payouts.map((p) => ({
      id: p._id,
      amount: p.amount,
      status: p.status,
      bank: maskBank(p.bank),
      createdAt: p.createdAt,
    })),
  });
});

module.exports = {
  getMyRiderProfile,
  setAvailability,
  updatePage,
  getRiderDashboard,
  getActiveOrders,
  advanceOrderStatus,
  getMyWaybills,
  getOpenWaybills,
  claimOpenWaybill,
  advanceWaybillStatus,
  requestPayout,
  getMyPayouts,
};
