const asyncHandler = require("express-async-handler");
const Rider = require("../models/Rider");
const Order = require("../models/Order");
const Transaction = require("../models/Transaction");
const { getIO } = require("../sockets/index");

// The rider-facing sub-flow a single order moves through once assigned.
// Mirrors the frontend's FLOW array exactly — keep these in sync. This is
// per-order now, not per-rider: each order in a rider's queue tracks its
// own position in this flow independently.
const RIDER_FLOW = ['rider_assigned', 'picked_up', 'on_the_way', 'delivered'];

// Placeholder commission split — replace with your real formula and call
// it wherever orders/quotes get created, not just here.
function computeRiderPayout(deliveryFee) {
  return Math.round(deliveryFee * 0.8 * 100) / 100;
}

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

// @desc   Get the rider's dashboard: lifetime stats + wallet + capacity
// @route  GET /api/riders/me/dashboard
// @access Private (rider)
const getRiderDashboard = asyncHandler(async (req, res) => {
  const rider = await Rider.findOne({ user: req.user._id });
  if (!rider) {
    res.status(404);
    throw new Error('Rider profile not found');
  }

  const [avgTimeAgg, walletTotals] = await Promise.all([
    Order.aggregate([
      { $match: { rider: rider._id, status: 'delivered', 'statusTimestamps.rider_assigned': { $exists: true } } },
      {
        $group: {
          _id: null,
          avgMinutes: {
            $avg: { $divide: [{ $subtract: ['$statusTimestamps.delivered', '$statusTimestamps.rider_assigned'] }, 60000] },
          },
        },
      },
    ]),
    Transaction.aggregate([
      { $match: { rider: rider._id } },
      {
        $group: {
          _id: '$status',
          net: { $sum: { $cond: [{ $eq: ['$type', 'credit'] }, '$amount', { $multiply: ['$amount', -1] }] } },
        },
      },
    ]),
  ]);

  const settled = walletTotals.find((g) => g._id === 'settled')?.net || 0;
  const pending = walletTotals.find((g) => g._id === 'pending')?.net || 0;

  res.json({
    success: true,
    data: {
      stats: {
        totalDelivered: rider.numDeliveries,
        totalRevenue: Math.round(settled * 100) / 100,
        avgDeliveryTimeMinutes: avgTimeAgg[0] ? Math.round(avgTimeAgg[0].avgMinutes) : null,
        rating: rider.rating,
      },
      wallet: {
        balance: Math.round(settled * 100) / 100,
        pending: Math.round(pending * 100) / 100,
      },
      capacity: {
        active: rider.currentOrders.length,
        max: rider.maxConcurrentOrders,
      },
    },
  });
});

// @desc   Get every order currently assigned to this rider
// @route  GET /api/riders/me/orders/active
// @access Private (rider)
const getActiveOrders = asyncHandler(async (req, res) => {
  const rider = await Rider.findOne({ user: req.user._id });
  if (!rider) {
    res.status(404);
    throw new Error('Rider profile not found');
  }

  // FIFO by assignment time — oldest-assigned order first, so the UI's
  // default ordering nudges the rider toward finishing what's been
  // waiting longest rather than whichever loaded last.
  const orders = await Order.find({
    rider: rider._id,
    status: { $in: ['rider_assigned', 'picked_up', 'on_the_way'] },
  })
    .sort({ 'statusTimestamps.rider_assigned': 1 })
    .populate('vendor', 'businessName location address')
    .populate('customer', 'name phone')
    .lean();

  res.json({ success: true, data: orders });
});

// @desc   Advance one order (from the rider's queue) to its next status
// @route  PATCH /api/riders/me/orders/:id/status
// @access Private (rider)
const advanceOrderStatus = asyncHandler(async (req, res) => {
  const rider = await Rider.findOne({ user: req.user._id });
  if (!rider) {
    res.status(404);
    throw new Error('Rider profile not found');
  }

  const order = await Order.findOne({ _id: req.params.id, rider: rider._id });
  if (!order) {
    res.status(404);
    throw new Error('Order not found for this rider');
  }

  const currentIndex = RIDER_FLOW.indexOf(order.status);
  if (currentIndex === -1 || currentIndex === RIDER_FLOW.length - 1) {
    res.status(400);
    throw new Error(`Order is not in an advanceable state (currently "${order.status}").`);
  }

  const nextStatus = RIDER_FLOW[currentIndex + 1];
  order.status = nextStatus;
  if (!order.statusTimestamps) order.statusTimestamps = {}; // guard: undefined until the first status write ever touches it
  order.statusTimestamps[nextStatus] = new Date();
  order.markModified('statusTimestamps'); // Mongoose doesn't auto-detect nested mutations on Mixed/Object-typed fields — without this, the timestamp can silently fail to persist even though the crash above is fixed
  await order.save();

  if (nextStatus === 'delivered') {
    // Free up exactly this order's slot AND bump the lifetime count in one
    // atomic write — doing these as two separate operations (a $pull then
    // a read-modify-write .save() of numDeliveries) leaves a window where
    // a concurrent request against the same rider could race the
    // increment. isAvailable is untouched: capacity (currentOrders vs
    // maxConcurrentOrders), not the online/offline toggle, is what gates
    // further assignment now.
    await Rider.updateOne(
      { _id: rider._id },
      {
        $pull: { currentOrders: order._id },
        $inc: { numDeliveries: 1 },
      },
    );

    if (order.riderPayout > 0) {
      await Transaction.create({
        rider: rider._id,
        order: order._id,
        type: 'credit',
        amount: order.riderPayout,
        status: 'pending',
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
    throw new Error('Rider profile not found');
  }

  const [walletTotals] = await Promise.all([
    Transaction.aggregate([
      { $match: { rider: rider._id, status: 'settled' } },
      {
        $group: {
          _id: null,
          net: { $sum: { $cond: [{ $eq: ['$type', 'credit'] }, '$amount', { $multiply: ['$amount', -1] }] } },
        },
      },
    ]),
  ]);

  const available = walletTotals[0]?.net || 0;
  if (available <= 0) {
    res.status(400);
    throw new Error('No available balance to pay out.');
  }

  const payoutTx = await Transaction.create({
    rider: rider._id,
    type: 'debit',
    amount: available,
    status: 'pending', // clears in the weekly payout run
    description: 'Payout request',
  });

  res.json({ success: true, data: payoutTx });
});

module.exports = {
  getMyRiderProfile,
  setAvailability,
  getRiderDashboard,
  getActiveOrders,
  advanceOrderStatus,
  requestPayout,
  computeRiderPayout,
};