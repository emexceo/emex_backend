// Assumes the same schema fields as before:
//   Order: status enum includes 'assign_riders'/'rider_assigned', plus
//     `rider`, `assignAttempts`, `statusTimestamps.rider_assigned`.
//   Rider: `currentLocation` (GeoJSON Point, 2dsphere), `isApproved`,
//     `isAvailable`, `currentOrders` (array) + `maxConcurrentOrders`.

const Order = require("../models/Order");
const Rider = require("../models/Rider");
const { getIO } = require("../sockets/io");
const { findDeliveryCity } = require("../config/deliveryCities");

const MANUAL_ASSIGNMENT_MESSAGE = "Okay, we'll manually take care of this.";

// Where the order is going, as { lat, lng }, or null if the order has no
// usable location. The Order model stores it as
// deliveryAddress.location.coordinates = [lng, lat]; the schema default of
// [0, 0] means no location was captured, so it counts as missing.
function getDropoffCoords(order) {
  const point = order.deliveryAddress?.location?.coordinates;
  if (Array.isArray(point) && point.length === 2) {
    const [lng, lat] = point.map(Number);
    if (Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0)) {
      return { lat, lng };
    }
  }
  return null;
}

const BASE_SEARCH_RADIUS_METERS = 5000;
const MAX_RADIUS_WIDENINGS = 3; // since there's no later cron tick to retry on, widen a few times in this same call before giving up
const CANDIDATE_LIMIT = 10; // cap per radius attempt — we only ever need a handful of nearest, not every rider in range

// TEMPORARY DEBUG HELPER — call this manually (e.g. from a one-off script
// or a debug route) with the vendor's [lng, lat] to see exactly which
// filter is excluding a rider you expect to match. Delete once the root
// cause is found.
async function debugRiderMatch(lng, lat, radiusMeters = BASE_SEARCH_RADIUS_METERS) {
  const total = await Rider.countDocuments({});
  const approved = await Rider.countDocuments({ isApproved: true });
  const available = await Rider.countDocuments({ isApproved: true, isAvailable: true });

  // Same as `available`, but also requires currentOrders to be a real array
  // AND under capacity. Any drop from `available` -> here likely means
  // currentOrders/maxConcurrentOrders is missing or misshapen on some docs.
  let underCapacity = "ERROR evaluating $expr — see error below";
  try {
    underCapacity = await Rider.countDocuments({
      isApproved: true,
      isAvailable: true,
      $expr: { $lt: [{ $size: { $ifNull: ["$currentOrders", []] } }, { $ifNull: ["$maxConcurrentOrders", 0] }] },
    });
  } catch (err) {
    console.error("[debugRiderMatch] $expr stage threw:", err.message);
  }

  // The count above says whether it matched, but not WHY — this projects
  // the literal computed values (and BSON types) $expr is comparing, per
  // rider, so a mismatch between "looks fine" and "$expr says no" is
  // explainable instead of a black box.
  const exprDebug = await Rider.aggregate([
    { $match: { isApproved: true, isAvailable: true } },
    {
      $project: {
        currentOrders: 1,
        maxConcurrentOrders: 1,
        currentOrdersType: { $type: "$currentOrders" },
        maxConcurrentOrdersType: { $type: "$maxConcurrentOrders" },
        computedSize: { $size: { $ifNull: ["$currentOrders", []] } },
        computedMax: { $ifNull: ["$maxConcurrentOrders", 0] },
        wouldMatch: {
          $lt: [
            { $size: { $ifNull: ["$currentOrders", []] } },
            { $ifNull: ["$maxConcurrentOrders", 0] },
          ],
        },
      },
    },
  ]);
  console.log(
    `[debugRiderMatch] $expr breakdown per rider (look for type mismatches or wouldMatch:false):`,
    JSON.stringify(exprDebug, null, 2),
  );

  // Riders matching everything except location — confirms the boolean/
  // capacity filters alone aren't the problem before we even involve $near.
  const nonGeoMatches = await Rider.find({
    isApproved: true,
    isAvailable: true,
  }).select("_id currentLocation currentOrders maxConcurrentOrders").lean();

  console.log(`[debugRiderMatch] total riders: ${total}`);
  console.log(`[debugRiderMatch] isApproved=true: ${approved}`);
  console.log(`[debugRiderMatch] isApproved=true AND isAvailable=true: ${available}`);
  console.log(`[debugRiderMatch] ...AND under capacity ($expr): ${underCapacity}`);
  console.log(
    `[debugRiderMatch] non-geo matches (${nonGeoMatches.length}):`,
    JSON.stringify(nonGeoMatches, null, 2), // JSON.stringify avoids Node's array-truncation in console.log
  );

  // Haversine distance in meters — cheap sanity check independent of Mongo's
  // own geo math, so we can tell "genuinely far apart" from "coordinates
  // are garbage / swapped" without relying on $near at all.
  function haversineMeters([lng1, lat1], [lng2, lat2]) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.asin(Math.sqrt(a));
  }

  for (const r of nonGeoMatches) {
    const coords = r.currentLocation?.coordinates;
    if (!coords || coords.length !== 2) {
      console.log(`[debugRiderMatch] rider ${r._id} has malformed coordinates:`, coords);
      continue;
    }
    const distance = haversineMeters([lng, lat], coords);
    console.log(
      `[debugRiderMatch] rider ${r._id} coordinates: [${coords[0]}, ${coords[1]}] — ${Math.round(distance)}m from vendor [${lng}, ${lat}]`,
    );
  }

  // Confirm the 2dsphere index actually exists — if this array is empty,
  // $near will never return anything no matter what data looks like.
  const indexes = await Rider.collection.indexes();
  const geoIndexes = indexes.filter((idx) =>
    Object.values(idx.key || {}).includes("2dsphere"),
  );
  console.log(
    `[debugRiderMatch] 2dsphere indexes on Rider collection:`,
    geoIndexes.length ? geoIndexes : "NONE FOUND — this is almost certainly the bug",
  );

  // Finally, the actual $near query with a generous radius, no other filters,
  // to confirm geo matching works in isolation.
  try {
    const geoOnly = await Rider.find({
      currentLocation: {
        $near: {
          $geometry: { type: "Point", coordinates: [lng, lat] },
          $maxDistance: radiusMeters,
        },
      },
    }).select("_id currentLocation").lean();
    console.log(
      `[debugRiderMatch] riders within ${radiusMeters}m of [${lng}, ${lat}] (geo filter only, no other conditions):`,
      geoOnly,
    );
  } catch (err) {
    console.error("[debugRiderMatch] $near query itself threw:", err.message);
  }
}

// Riders with spare capacity near (lng, lat), nearest first — $near
// returns results pre-sorted by distance, which is what lets "closest
// rider" just mean "candidates[0]" below. `excludeIds` filters out riders
// we've already tried (and lost the claim race on) in an earlier,
// smaller-radius attempt, so widening doesn't just re-fetch the same
// already-failed candidates.
async function findAvailableRidersNear(lng, lat, radius, excludeIds) {
  return Rider.find({
    _id: { $nin: excludeIds },
    isApproved: true,
    isAvailable: true,
    $expr: { $lt: [{ $size: "$currentOrders" }, "$maxConcurrentOrders"] },
    currentLocation: {
      $near: {
        $geometry: { type: "Point", coordinates: [lng, lat] },
        $maxDistance: radius,
      },
    },
  }).limit(CANDIDATE_LIMIT);
}

// Tries to atomically claim one specific rider's last free slot. Re-checks
// capacity in the filter (not just relying on the find above) since
// another assignment could have filled them in the gap between the find
// and this write.
async function claimRider(riderId, orderId) {
  return Rider.findOneAndUpdate(
    {
      _id: riderId,
      isAvailable: true,
      $expr: { $lt: [{ $size: "$currentOrders" }, "$maxConcurrentOrders"] },
    },
    { $push: { currentOrders: orderId } },
    { new: true },
  );
}

/**
 * Call this the moment a vendor marks an order ready for pickup (i.e. the
 * order enters 'assign_riders'). Finds the nearest available rider to the
 * vendor and assigns the order to them in real time.
 *
 * `callback` is expected to be a socket.io ack — it MUST be called on
 * every path (success or failure), or the client's ack timeout fires and
 * the UI shows a generic "didn't hear back" error even when we know
 * exactly what went wrong here.
 */
async function assignRiderToOrder(orderId, callback) {
  const respond = typeof callback === "function" ? callback : () => {};

  const order = await Order.findById(orderId).populate(
    "vendor",
    "location businessName",
  );
  if (!order) {
    console.error(`[assignRiderToOrder] order ${orderId} not found`);
    respond({ success: false, message: "Order not found." });
    return;
  }
  if (order.status == "rider_assigned") {
    // Already assigned (or moved on) by the time this ran — nothing to do,
    // but the client is still waiting on an ack, so tell it we're done.
    respond({ success: true, order });
    return;
  }

  // Only deliver to cities we cover (the city itself or within the radius set
  // in config/deliveryCities.js). Anywhere else, don't search for a rider:
  // mark the order rider_assigned with no rider so it moves on, and let the
  // team arrange delivery by hand. These show up in the admin dashboard as
  // orders needing a rider.
  const dropoff = getDropoffCoords(order);
  const area = dropoff ? findDeliveryCity(dropoff.lat, dropoff.lng) : null;
  if (!area) {
    const reason = dropoff
      ? "outside our delivery area"
      : "no delivery coordinates on the order";
    console.warn(
      `[assignRiderToOrder] order ${orderId} is ${reason} — leaving it for manual assignment`,
    );

    const manualOrder = await Order.findOneAndUpdate(
      { _id: order._id, status: order.status }, // same guard as below: only if nothing changed it since we read it
      {
        $set: {
          status: "rider_assigned",
          rider: null,
          "statusTimestamps.rider_assigned": new Date(),
        },
        $push: {
          statusHistory: {
            status: "rider_assigned",
            note: `Manual rider assignment needed: ${reason}`,
            changedAt: new Date(),
          },
        },
      },
      { new: true },
    );

    if (!manualOrder) {
      respond({ success: false, message: "Order was already updated elsewhere." });
      return;
    }
    respond({
      success: true,
      manual: true,
      message: MANUAL_ASSIGNMENT_MESSAGE,
      order: manualOrder,
    });
    return;
  }

  if (!order.vendor?.location?.coordinates) {
    console.error(
      `[assignRiderToOrder] order ${orderId}'s vendor has no location — can't search for a rider`,
    );
    await Order.updateOne({ _id: order._id }, { $inc: { assignAttempts: 1 } });
    respond({ success: false, message: "Vendor location is not set — can't search for a rider." });
    return;
  }

  const [lng, lat] = order.vendor.location.coordinates;

  const triedIds = [];
  let radius = BASE_SEARCH_RADIUS_METERS;
  let claimedRider = null;

  for (let attempt = 0; attempt <= MAX_RADIUS_WIDENINGS && !claimedRider; attempt++) {
    const candidates = await findAvailableRidersNear(lng, lat, radius, triedIds);

    // $near already sorted these nearest-first — try them in order, so the
    // first successful claim is the closest currently-available rider.
    for (const candidate of candidates) {
      triedIds.push(candidate._id);
      claimedRider = await claimRider(candidate._id, order._id);
      if (claimedRider) break;
    }

    if (!claimedRider) radius *= 2; // widen and try again immediately — no cron tick to come back to this later
  }

  if (!claimedRider) {
    await Order.updateOne({ _id: order._id }, { $inc: { assignAttempts: 1 } });
    console.warn(
      `[assignRiderToOrder] no rider claimed for order ${orderId} after widening to ${radius}m (tried ${triedIds.length} candidates)`,
    );
    respond({ success: false, message: "No available rider found nearby. We'll keep trying." });
    return;
  }

  const updatedOrder = await Order.findOneAndUpdate(
    { _id: order._id, status: order.status }, // optimistic concurrency: only succeed if the status hasn't changed since we read it above — don't hardcode an intermediate status ('assign_riders') that nothing in the actual flow ever sets
    {
      $set: {
        status: "rider_assigned",
        rider: claimedRider._id,
        "statusTimestamps.rider_assigned": new Date(),
      },
    },
    { new: true },
  );

  if (!updatedOrder) {
    // Order itself got assigned by something else between our read and
    // this write — release the rider slot we just claimed.
    await Rider.updateOne(
      { _id: claimedRider._id },
      { $pull: { currentOrders: order._id } },
    );
    respond({ success: false, message: "Order was already updated elsewhere." });
    return;
  }

  console.log(updatedOrder.deliveryAddress)

  const io = getIO();
  io.to(`rider:${claimedRider._id}`).emit("order:assigned", {
    orderId: updatedOrder._id,
    vendorName: order.vendor.businessName,
    vendorLocation: order.vendor.location,
    deliveryAddress: updatedOrder.deliveryAddress,
    total: updatedOrder.total,
    itemCount: updatedOrder.items?.length ?? 0,
  });

  // Respond to the requesting client
  respond({
    success: true,
    order: updatedOrder,
  });
}

module.exports = { assignRiderToOrder, debugRiderMatch };