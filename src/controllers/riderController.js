const asyncHandler = require("express-async-handler");
const Rider = require("../models/Rider");
const Order = require("../models/Order");
const Transaction = require("../models/Transaction");
const { getIO } = require("../sockets/index");

// @desc   Get logged-in rider's profile
// @route  GET /api/riders/me
// @access Private (rider)
const getMyRiderProfile = asyncHandler(async (req, res) => {
  const rider = await Rider.findOne({ user: req.user._id });
  if (!rider) {
    res.status(404);
    throw new Error("Rider profile not found");
  }
  res.json({ success: true, data: rider });
});

// @desc   Go online/offline
// @route  PATCH /api/riders/me/availability
// @access Private (rider)
const setAvailability = asyncHandler(async (req, res) => {
  const rider = await Rider.findOne({ user: req.user._id });
  if (!rider) {
    res.status(404);
    throw new Error("Rider profile not found");
  }
  rider.isAvailable = !!req.body.isAvailable;
  await rider.save();
  res.json({ success: true, data: { isAvailable: rider.isAvailable } });
});

// @desc   Update location via REST (fallback; prefer the socket 'rider:location' event for live updates)
// @route  PATCH /api/riders/me/location
// @access Private (rider)
const updateLocation = asyncHandler(async (req, res) => {
  const { lng, lat } = req.body;
  const rider = await Rider.findOneAndUpdate(
    { user: req.user._id },
    { currentLocation: { type: "Point", coordinates: [lng, lat] } },
    { new: true },
  );
  if (!rider) {
    res.status(404);
    throw new Error("Rider profile not found");
  }
  res.json({ success: true, data: rider.currentLocation });
});

// The rider-facing sub-flow an order moves through once a rider has been
// assigned. Mirrors the frontend's FLOW array exactly — keep these in sync.
const RIDER_FLOW = ["rider_assigned", "picked_up", "on_the_way", "delivered"];

// Placeholder commission split — 80% of the delivery fee goes to the
// rider, 20% stays with the platform. Replace with your real formula (flat
// rate + per-km, tiered, whatever it actually is) and call this wherever
// orders/quotes get created, not just here.
function computeRiderPayout(deliveryFee) {
  return Math.round(deliveryFee * 0.6 * 100) / 100;
}

// @desc   Get the rider's dashboard: lifetime stats + wallet
// @route  GET /api/riders/me/dashboard
// @access Private (rider)
const getRiderDashboard = asyncHandler(async (req, res) => {
  const rider = await Rider.findOne({ user: req.user._id });
  if (!rider) {
    res.status(404);
    throw new Error("Rider profile not found");
  }

  const [avgTimeAgg, walletTotals] = await Promise.all([
    Order.aggregate([
      {
        $match: {
          rider: rider._id,
          status: "delivered",
          "statusTimestamps.rider_assigned": { $exists: true },
        },
      },
      {
        $group: {
          _id: null,
          avgMinutes: {
            $avg: {
              $divide: [
                {
                  $subtract: [
                    "$statusTimestamps.delivered",
                    "$statusTimestamps.rider_assigned",
                  ],
                },
                60000,
              ],
            },
          },
        },
      },
    ]),
    Transaction.aggregate([
      { $match: { rider: rider._id } },
      {
        $group: {
          _id: "$status",
          net: {
            $sum: {
              $cond: [
                { $eq: ["$type", "credit"] },
                "$amount",
                { $multiply: ["$amount", -1] },
              ],
            },
          },
        },
      },
    ]),
  ]);

  const settled = walletTotals.find((g) => g._id === "settled")?.net || 0;
  const pending = walletTotals.find((g) => g._id === "pending")?.net || 0;

  res.json({
    success: true,
    data: {
      stats: {
        totalDelivered: rider.numDeliveries,
        totalRevenue: Math.round(settled * 100) / 100, // lifetime settled earnings
        avgDeliveryTimeMinutes: avgTimeAgg[0]
          ? Math.round(avgTimeAgg[0].avgMinutes)
          : null,
        rating: rider.rating,
      },
      wallet: {
        balance: Math.round(settled * 100) / 100,
        pending: Math.round(pending * 100) / 100,
      },
    },
  });
});

// @desc   Get the rider's current order, if any (rider_assigned/picked_up/on_the_way)
// @route  GET /api/riders/me/orders/active
// @access Private (rider)
const getActiveOrder = asyncHandler(async (req, res) => {
  const rider = await Rider.findOne({ user: req.user._id });
  if (!rider) {
    res.status(404);
    throw new Error("Rider profile not found");
  }

  const order = await Order.findOne({
    rider: rider._id,
    status: { $in: ["rider_assigned", "picked_up", "on_the_way"] },
  })
    .populate("vendor", "businessName location address")
    .populate("customer", "name phone")
    .lean();

  res.json({ success: true, data: order || null });
});

// @desc   Advance an order to the next step in the rider flow
// @route  PATCH /api/riders/me/orders/:id/status
// @access Private (rider)
const advanceOrderStatus = asyncHandler(async (req, res) => {
  const rider = await Rider.findOne({ user: req.user._id });
  if (!rider) {
    res.status(404);
    throw new Error("Rider profile not found");
  }

  const order = await Order.findOne({ _id: req.params.id, rider: rider._id });
  if (!order) {
    res.status(404);
    throw new Error("Order not found for this rider");
  }

  const currentIndex = RIDER_FLOW.indexOf(order.status);
  if (currentIndex === -1 || currentIndex === RIDER_FLOW.length - 1) {
    res.status(400);
    throw new Error(
      `Order is not in an advanceable state (currently "${order.status}").`,
    );
  }

  const nextStatus = RIDER_FLOW[currentIndex + 1];

  order.status = nextStatus;
  order.statusTimestamps[nextStatus] = new Date();
  await order.save();

  if (nextStatus === "delivered") {
    // Free the rider up for their next assignment and credit their payout
    // as a pending transaction — it settles in the weekly payout run, not
    // immediately.
    rider.currentOrder = null;
    rider.isAvailable = true;
    rider.numDeliveries += 1;
    await rider.save();

    if (order.riderPayout > 0) {
      await Transaction.create({
        rider: rider._id,
        order: order._id,
        type: "credit",
        amount: order.riderPayout,
        status: "pending",
        description: `Delivery payout — order #${order._id.toString().slice(-4)}`,
      });
    }
  }

  res.json({ success: true, data: order });
});

// @desc   Request a payout of the rider's available (settled) balance
// @route  POST /api/riders/me/payouts
// @access Private (rider)
const requestPayout = asyncHandler(async (req, res) => {
  const rider = await Rider.findOne({ user: req.user._id });
  if (!rider) {
    res.status(404);
    throw new Error("Rider profile not found");
  }

  const [walletTotals] = await Promise.all([
    Transaction.aggregate([
      { $match: { rider: rider._id, status: "settled" } },
      {
        $group: {
          _id: null,
          net: {
            $sum: {
              $cond: [
                { $eq: ["$type", "credit"] },
                "$amount",
                { $multiply: ["$amount", -1] },
              ],
            },
          },
        },
      },
    ]),
  ]);

  const available = walletTotals[0]?.net || 0;
  if (available <= 0) {
    res.status(400);
    throw new Error("No available balance to pay out.");
  }

  const payoutTx = await Transaction.create({
    rider: rider._id,
    type: "debit",
    amount: available,
    status: "pending", // clears in the weekly payout run
    description: "Payout request",
  });

  res.json({ success: true, data: payoutTx });
});

module.exports = {
  getMyRiderProfile,
  setAvailability,
  updateLocation,
  getRiderDashboard,
  getActiveOrder,
  advanceOrderStatus,
  requestPayout,
  computeRiderPayout,
};
