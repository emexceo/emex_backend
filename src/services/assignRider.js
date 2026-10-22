// Assigns an order to the closest available rider.
//
// "Closest" means nearest to the vendor (where the order is picked up), by
// straight-line distance from the rider's last known location. There is no
// city or delivery-area check: wherever the order is, the nearest rider
// who is approved, online and has a free slot gets it.
//
// Fields used:
//   Order: status ('ready_for_pickup' -> 'rider_assigned'), `rider`,
//          `assignAttempts`, `statusTimestamps.rider_assigned`.
//   Rider: `currentLocation` (GeoJSON Point, 2dsphere index), `isApproved`,
//          `isAvailable`, `currentOrders` + `maxConcurrentOrders`.

const Order = require("../models/Order");
const Rider = require("../models/Rider");
const { getIO } = require("../sockets/io");

const CANDIDATES_PER_ROUND = 10;
const MAX_ROUNDS = 5; // rounds only repeat when every candidate in a round was taken by another assignment first

// Optional safety cap in km. Unset (the default) means no limit: the nearest
// available rider is used however far away they are.
const MAX_DISTANCE_METERS = Number(process.env.ASSIGN_MAX_KM) > 0 ? Number(process.env.ASSIGN_MAX_KM) * 1000 : null;

// Available riders nearest to (lng, lat), closest first. `$near` returns
// results sorted by distance, so candidates[0] is the closest rider.
// `excludeIds` skips riders already tried in an earlier round.
function findNearestAvailableRiders(lng, lat, excludeIds) {
  return Rider.find({
    _id: { $nin: excludeIds },
    isApproved: true,
    isAvailable: true,
    $expr: { $lt: [{ $size: "$currentOrders" }, "$maxConcurrentOrders"] },
    currentLocation: {
      $near: {
        $geometry: { type: "Point", coordinates: [lng, lat] },
        ...(MAX_DISTANCE_METERS && { $maxDistance: MAX_DISTANCE_METERS }),
      },
    },
  }).limit(CANDIDATES_PER_ROUND);
}

// Atomically takes one free slot on a rider. Capacity is re-checked in the
// filter because another assignment may have filled them since the find.
function claimRider(riderId, orderId) {
  return Rider.findOneAndUpdate(
    {
      _id: riderId,
      isApproved: true,
      isAvailable: true,
      $expr: { $lt: [{ $size: "$currentOrders" }, "$maxConcurrentOrders"] },
    },
    { $push: { currentOrders: orderId } },
    { new: true },
  );
}

/**
 * Call when a vendor marks an order ready for pickup. Finds the closest
 * available rider to the vendor and assigns the order to them.
 *
 * `callback` is a socket.io ack and is called on every path, success or
 * failure, so the client never waits for an ack that doesn't come.
 */
async function assignRiderToOrder(orderId, callback) {
  const respond = typeof callback === "function" ? callback : () => {};

  const order = await Order.findById(orderId).populate("vendor", "location businessName");
  if (!order) {
    respond({ success: false, message: "Order not found." });
    return;
  }
  if (order.status === "rider_assigned") {
    respond({ success: true, order }); // already done; the client is still waiting on an ack
    return;
  }
  if (order.status !== "ready_for_pickup") {
    respond({ success: false, message: "This order isn't ready for a rider yet." });
    return;
  }

  const coords = order.vendor?.location?.coordinates;
  const [lng, lat] = Array.isArray(coords) ? coords.map(Number) : [];
  if (!Number.isFinite(lng) || !Number.isFinite(lat) || (lng === 0 && lat === 0)) {
    await Order.updateOne({ _id: order._id }, { $inc: { assignAttempts: 1 } });
    respond({ success: false, message: "Vendor location is not set, so we can't find the closest rider." });
    return;
  }

  const triedIds = [];
  let claimedRider = null;

  for (let round = 0; round < MAX_ROUNDS && !claimedRider; round += 1) {
    const candidates = await findNearestAvailableRiders(lng, lat, triedIds);
    if (candidates.length === 0) break; // nobody left to try

    // Nearest first, so the first successful claim is the closest rider.
    for (const candidate of candidates) {
      triedIds.push(candidate._id);
      claimedRider = await claimRider(candidate._id, order._id);
      if (claimedRider) break;
    }
  }

  if (!claimedRider) {
    await Order.updateOne({ _id: order._id }, { $inc: { assignAttempts: 1 } });
    respond({ success: false, message: "No available rider found right now. We'll keep trying." });
    return;
  }

  const updatedOrder = await Order.findOneAndUpdate(
    { _id: order._id, status: order.status }, // only if nothing changed the order since we read it
    {
      $set: {
        status: "rider_assigned",
        rider: claimedRider._id,
        "statusTimestamps.rider_assigned": new Date(),
      },
      $push: { statusHistory: { status: "rider_assigned", changedAt: new Date() } },
    },
    { new: true },
  );

  if (!updatedOrder) {
    // The order was changed elsewhere in the meantime: give the slot back.
    await Rider.updateOne({ _id: claimedRider._id }, { $pull: { currentOrders: order._id } });
    respond({ success: false, message: "Order was already updated elsewhere." });
    return;
  }

  try {
    getIO()
      .to(`rider:${claimedRider._id}`)
      .emit("order:assigned", {
        orderId: updatedOrder._id,
        vendorName: order.vendor.businessName,
        vendorLocation: order.vendor.location,
        deliveryAddress: updatedOrder.deliveryAddress,
        total: updatedOrder.pricing?.total,
        earning: updatedOrder.riderPayout,
        itemCount: updatedOrder.items?.length ?? 0,
      });
  } catch {
    /* sockets not running (e.g. in tests): the rider sees it on next refresh */
  }

  respond({ success: true, order: updatedOrder });
}

module.exports = { assignRiderToOrder };