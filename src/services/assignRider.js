
// Assumes the same schema fields as before:
//   Order: status enum includes 'assign_riders'/'rider_assigned', plus
//     `rider`, `assignAttempts`, `statusTimestamps.rider_assigned`.
//   Rider: `currentLocation` (GeoJSON Point, 2dsphere), `isApproved`,
//     `isAvailable`, `currentOrders` (array) + `maxConcurrentOrders`.

const Order = require('../models/Order');
const Rider = require('../models/Rider');
const { getIO } = require('../sockets/index');

const BASE_SEARCH_RADIUS_METERS = 5000;
const MAX_RADIUS_WIDENINGS = 3; // since there's no later cron tick to retry on, widen a few times in this same call before giving up

// Riders with spare capacity near (lng, lat), nearest first — $near
// returns results pre-sorted by distance, which is what lets "closest
// rider" just mean "first candidate" below.
async function findAvailableRidersNear(lng, lat, radius) {
  return Rider.find({
    isApproved: true,
    isAvailable: true,
    $expr: { $lt: [{ $size: '$currentOrders' }, '$maxConcurrentOrders'] },
    currentLocation: {
      $near: {
        $geometry: { type: 'Point', coordinates: [lng, lat] },
        $maxDistance: radius,
      },
    },
  });
}

// Tries to atomically claim one specific rider's last free slot. Re-checks
// capacity in the filter (not just relying on the find above) since
// another assignment could have filled them in the gap between the find
// and this write.
async function claimRider(riderId, orderId) {
  return Rider.findOneAndUpdate(
    { _id: riderId, isAvailable: true, $expr: { $lt: [{ $size: '$currentOrders' }, '$maxConcurrentOrders'] } },
    { $push: { currentOrders: orderId } },
    { new: true }
  );
}

/**
 * Call this the moment a vendor marks an order ready for pickup (i.e. the
 * order enters 'assign_riders'). Finds the nearest available rider to the
 * vendor and assigns the order to them in real time.
 */
async function assignRiderToOrder(orderId) {
  const order = await Order.findById(orderId).populate('vendor', 'location businessName');
  if (!order) {
    console.error(`[assignRiderToOrder] order ${orderId} not found`);
    return;
  }
  if (order.status !== 'assign_riders') {
    // Already assigned (or moved on) by the time this ran — nothing to do.
    return;
  }
  if (!order.vendor?.location?.coordinates) {
    console.error(`[assignRiderToOrder] order ${orderId}'s vendor has no location — can't search for a rider`);
    await Order.updateOne({ _id: order._id }, { $inc: { assignAttempts: 1 } });
    return;
  }

  const [lng, lat] = order.vendor.location.coordinates;

  let candidates = [];
  let radius = BASE_SEARCH_RADIUS_METERS;
  for (let attempt = 0; attempt <= MAX_RADIUS_WIDENINGS; attempt++) {
    candidates = await findAvailableRidersNear(lng, lat, radius);
    if (candidates.length > 0) break;
    radius *= 2; // widen and try again immediately — no cron tick to come back to this later
  }

  if (candidates.length === 0) {
    await Order.updateOne({ _id: order._id }, { $inc: { assignAttempts: 1 } });
    console.warn(`[assignRiderToOrder] no available rider found for order ${orderId} within ${radius}m`);
    return;
  }

  // Only one available rider in range — send it straight to them, no
  // distance comparison needed.
  //
  // Two or more — $near already sorted them nearest-first, so the closest
  // one is simply candidates[0]. If claiming them loses a race (someone
  // else's assignment filled their last slot in the meantime), fall
  // through to the next-nearest candidate rather than giving up.
  let claimedRider = null;
  for (const candidate of candidates) {
    claimedRider = await claimRider(candidate._id, order._id);
    if (claimedRider) break;
  }

  if (!claimedRider) {
    // Every candidate we saw got claimed by something else in the gap
    // between our find and our writes — bump the attempt count; the next
    // trigger (e.g. the vendor retries, or you wire this into a
    // rider-comes-online event too) will re-search fresh.
    await Order.updateOne({ _id: order._id }, { $inc: { assignAttempts: 1 } });
    console.warn(`[assignRiderToOrder] lost the claim race on every candidate for order ${orderId}`);
    return;
  }

  const updatedOrder = await Order.findOneAndUpdate(
    { _id: order._id, status: 'assign_riders' },
    {
      $set: {
        status: 'rider_assigned',
        rider: claimedRider._id,
        'statusTimestamps.rider_assigned': new Date(),
      },
    },
    { new: true }
  );

  if (!updatedOrder) {
    // Order itself got assigned by something else between our read and
    // this write — release the rider slot we just claimed.
    await Rider.updateOne({ _id: claimedRider._id }, { $pull: { currentOrders: order._id } });
    return;
  }

  const io = getIO();
  io.to(`rider:${claimedRider._id}`).emit('order:assigned', {
    orderId: updatedOrder._id,
    vendorName: order.vendor.businessName,
    vendorLocation: order.vendor.location,
    deliveryAddress: updatedOrder.deliveryAddress,
    total: updatedOrder.total,
    itemCount: updatedOrder.items?.length ?? 0,
  });
}

module.exports = { assignRiderToOrder };