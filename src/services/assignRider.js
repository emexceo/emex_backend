// Runs on a schedule (see startRiderAssignmentCron below) and does one job:
// find every Order stuck in 'assign_riders', find that order's vendor's
// nearest available rider, atomically claim both, then push the
// assignment down the rider's own socket room in real time.
//
// Assumes:
//   - Order.status includes 'assign_riders' and 'rider_assigned', and Order
//     has a `rider: ObjectId ref Rider` field and a `assignAttempts: Number`
//     field (default 0) — add `assignAttempts` to your existing Order model
//     if it isn't there yet; it's what lets a quiet-radius order retry with
//     a wider search instead of failing forever.
//   - Rider model has: `location` (GeoJSON Point, 2dsphere indexed),
//     `isOnline: Boolean`, `isAvailable: Boolean`, `currentOrder: ObjectId
//     ref Order`. Add whichever of these your Rider model is missing.
//   - A Socket.IO server instance is reachable via getIO() (see
//     lib/socket.js reference below) and every connected rider socket has
//     already joined a room named `rider:${riderId}` on connection.

const cron = require('node-cron');
const Order = require('../models/Order');
const Rider = require('../models/Rider');
const { getIO } = require('../lib/socket');

const CRON_EXPRESSION = '*/10 * * * * *'; // every 10 seconds
const BASE_SEARCH_RADIUS_METERS = 5000;
const MAX_ASSIGN_ATTEMPTS = 6; // ~6 widening retries before it needs a human to look at it

async function assignPendingOrders() {
  const pendingOrders = await Order.find({
    status: 'assign_riders',
    assignAttempts: { $lt: MAX_ASSIGN_ATTEMPTS },
  })
    .populate('vendor', 'location businessName')
    .lean();

  // Sequential on purpose: assigning one order at a time avoids two orders
  // in the same tick racing for the same nearest rider — with N orders
  // this tick is at most N round trips slower, which is fine at a
  // per-cron-tick cadence of seconds, not milliseconds.
  for (const order of pendingOrders) {
    try {
      await assignOneOrder(order);
    } catch (err) {
      console.error(`[riderAssignmentCron] failed to assign order ${order._id}:`, err);
    }
  }
}

async function assignOneOrder(order) {
  if (!order.vendor?.location?.coordinates) {
    // No vendor location to search around — bump the attempt count so this
    // doesn't spin forever, but leave the order visible for manual
    // follow-up rather than silently dropping it.
    await Order.updateOne({ _id: order._id }, { $inc: { assignAttempts: 1 } });
    return;
  }

  const attempts = order.assignAttempts || 0;
  const [lng, lat] = order.vendor.location.coordinates;
  // Widen the search radius on each retry so an order in a quiet area
  // eventually finds someone instead of failing forever at a tight radius.
  const radius = BASE_SEARCH_RADIUS_METERS * (1 + attempts);

  // Atomic claim: the filter (isAvailable: true, currentOrder: null) only
  // matches an unclaimed rider, and Mongo evaluates + updates in one step —
  // so if two cron ticks (or two server instances running this same cron)
  // land on the same rider at once, only one findOneAndUpdate can win.
  const rider = await Rider.findOneAndUpdate(
    {
      isOnline: true,
      isAvailable: true,
      currentOrder: null,
      location: {
        $near: {
          $geometry: { type: 'Point', coordinates: [lng, lat] },
          $maxDistance: radius,
        },
      },
    },
    { $set: { isAvailable: false, currentOrder: order._id } },
    { new: true }
  );

  if (!rider) {
    await Order.updateOne({ _id: order._id }, { $inc: { assignAttempts: 1 } });
    return;
  }

  // Same atomic-claim pattern on the order side: only succeeds if the
  // order is still 'assign_riders' — guards against a slow previous tick
  // (or another instance) having assigned it in the gap between our read
  // above and this write.
  const updatedOrder = await Order.findOneAndUpdate(
    { _id: order._id, status: 'assign_riders' },
    {
      $set: {
        status: 'rider_assigned',
        rider: rider._id,
        'statusTimestamps.rider_assigned': new Date(),
      },
    },
    { new: true }
  );

  if (!updatedOrder) {
    // Lost the race on the order after already claiming the rider — free
    // the rider back up rather than leaving them stuck unavailable with
    // nothing assigned.
    await Rider.updateOne({ _id: rider._id }, { $set: { isAvailable: true, currentOrder: null } });
    return;
  }

  const io = getIO();
  io.to(`rider:${rider._id}`).emit('order:assigned', {
    orderId: updatedOrder._id,
    vendorName: order.vendor.businessName,
    vendorLocation: order.vendor.location,
    deliveryAddress: updatedOrder.deliveryAddress,
    total: updatedOrder.total,
    itemCount: updatedOrder.items?.length ?? 0,
  });
}

function startRiderAssignmentCron() {
  cron.schedule(CRON_EXPRESSION, () => {
    assignPendingOrders().catch((err) => {
      console.error('[riderAssignmentCron] tick failed:', err);
    });
  });
}

module.exports = { startRiderAssignmentCron, assignPendingOrders };