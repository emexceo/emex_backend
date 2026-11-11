const Waybill = require("../models/Waybill");
const Rider = require("../models/Rider");
const Transaction = require("../models/Transaction");
const { getRoadDistanceKm } = require("../utils/geo");
const { calculateWaybillFee, riderEarning } = require("../utils/fee");
const { generateWaybillId, generateWaybillReference } = require("../utils/codes");
const { recordCompletedJob } = require("./riderStats");
const { emitTo } = require("./orderEvents");
const { verifyTransaction } = require("./paystackService");
const { haversineKm } = require("../utils/geo");
const cfg = require("../config/business");

class WaybillError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

// What a rider can do next with a waybill.
const RIDER_TRANSITIONS = {
  created: ["picked_up", "cancelled"],
  picked_up: ["in_transit"],
  in_transit: ["delivered"],
};

const isCoord = (lat, lng) =>
  Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);

/** Validates { lat, lng } from the client and returns numbers. */
function parsePoint(point, label) {
  const lat = Number(point?.lat);
  const lng = Number(point?.lng);
  if (!isCoord(lat, lng)) throw new WaybillError(`Pin the ${label} location on the map so we can price the delivery.`);
  return { lat, lng };
}

async function quote({ pickup, dropoff, size }) {
  const from = parsePoint(pickup, "pickup");
  const to = parsePoint(dropoff, "drop-off");
  const { distanceKm } = await getRoadDistanceKm(from.lat, from.lng, to.lat, to.lng);
  const rounded = Math.round(distanceKm * 10) / 10;
  return { distanceKm: rounded, fee: calculateWaybillFee({ distanceKm: rounded, size }), size };
}

/** A rider's page only works for approved riders who take waybills. */
async function findBookableRider(code) {
  const rider = await Rider.findOne({ publicCode: String(code || "").trim().toUpperCase() });
  if (!rider || !rider.isApproved) throw new WaybillError("We couldn't find that rider.", 404);
  if (!rider.acceptingWaybills) {
    throw new WaybillError("This rider isn't taking waybills right now.", 409);
  }
  return rider;
}

const stringOr = (v, max) => String(v ?? "").trim().slice(0, max);

/**
 * Step 1: the client submits the details. The server fixes the fee and
 * creates the waybill as `awaiting_payment`, with the Paystack reference the
 * client must pay with.
 */
async function createWaybill({ riderCode, sender, pickup, dropoff, package: pkg }) {
  // With a rider code the waybill goes straight to that rider; without one it
  // goes on the open board for any approved rider to claim.
  const direct = !!String(riderCode || "").trim();
  const size = ["small", "medium", "large"].includes(pkg?.size) ? pkg.size : "small";
  const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(sender?.email || ""));
  if (!stringOr(sender?.name, 100) || !emailOk || !stringOr(sender?.phone, 30)) {
    throw new WaybillError("Your name, a valid email and your phone number are required.");
  }
  if (!stringOr(pickup?.address, 300) || !stringOr(dropoff?.address, 300)) {
    throw new WaybillError("Pickup and drop-off addresses are required.");
  }
  if (!stringOr(dropoff?.contactName, 100) || !stringOr(dropoff?.contactPhone, 30)) {
    throw new WaybillError("The receiver's name and phone number are required.");
  }
  if (!stringOr(pkg?.description, 300)) throw new WaybillError("Describe what is being sent.");

  const from = parsePoint(pickup, "pickup");
  const to = parsePoint(dropoff, "drop-off");

  // Cheap checks are done; now the database and the routing service.
  const rider = direct ? await findBookableRider(riderCode) : null;
  const priced = await quote({ pickup, dropoff, size });

  const waybill = await Waybill.create({
    waybillId: generateWaybillId(),
    dispatch: direct ? "direct" : "open",
    rider: rider ? rider._id : null,
    sender: {
      name: stringOr(sender.name, 100),
      email: stringOr(sender.email, 200).toLowerCase(),
      phone: stringOr(sender.phone, 30),
    },
    pickup: {
      address: stringOr(pickup.address, 300),
      location: { type: "Point", coordinates: [from.lng, from.lat] },
      contactName: stringOr(pickup.contactName || sender.name, 100),
      contactPhone: stringOr(pickup.contactPhone || sender.phone, 30),
    },
    dropoff: {
      address: stringOr(dropoff.address, 300),
      location: { type: "Point", coordinates: [to.lng, to.lat] },
      contactName: stringOr(dropoff.contactName, 100),
      contactPhone: stringOr(dropoff.contactPhone, 30),
    },
    package: {
      description: stringOr(pkg.description, 300),
      size,
      note: stringOr(pkg.note, 300) || undefined,
    },
    distanceKm: priced.distanceKm,
    fee: priced.fee,
    riderPayout: riderEarning(priced.fee),
    payment: { reference: generateWaybillReference(), status: "pending" },
    status: "awaiting_payment",
    statusHistory: [{ status: "awaiting_payment", changedAt: new Date() }],
  });
  return waybill;
}

/**
 * Step 2: payment is confirmed (by the client's confirm call or by the
 * webhook, whichever arrives first; both are safe to run more than once).
 * `paid` is what Paystack says was charged.
 */
async function confirmPayment(waybill, paid) {
  if (waybill.status !== "awaiting_payment") return waybill; // already confirmed (or cancelled)

  if (paid.status !== "success") {
    throw new WaybillError("Payment was not successful.", 402);
  }
  if (paid.currency !== "NGN" || paid.amountKobo !== Math.round(waybill.fee * 100)) {
    console.error(
      `Waybill ${waybill.waybillId}: paid ${paid.amountKobo} ${paid.currency}, expected ${Math.round(waybill.fee * 100)} kobo`,
    );
    throw new WaybillError("The amount paid does not match the delivery fee. Please contact support.", 400);
  }

  const now = new Date();
  const confirmed = await Waybill.findOneAndUpdate(
    { _id: waybill._id, status: "awaiting_payment" },
    {
      $set: { status: "created", "payment.status": "paid", "payment.paidAt": now },
      $push: { statusHistory: { status: "created", changedAt: now } },
    },
    { new: true },
  );
  if (!confirmed) return Waybill.findById(waybill._id); // someone else confirmed it a moment ago

  try {
    await Transaction.findOneAndUpdate(
      { reference: confirmed.payment.reference },
      {
        $set: { waybill: confirmed._id, rider: confirmed.rider, description: `Waybill ${confirmed.waybillId}` },
        $setOnInsert: {
          reference: confirmed.payment.reference,
          type: "waybill_payment",
          amount: confirmed.fee,
          currency: "NGN",
          method: "paystack",
          status: "success",
          confirmedAt: now,
        },
      },
      { upsert: true },
    );
  } catch (err) {
    console.error(`Could not record transaction for waybill ${confirmed.waybillId}:`, err.message);
  }

  const ping = {
    waybillId: confirmed.waybillId,
    pickup: confirmed.pickup?.address,
    dropoff: confirmed.dropoff?.address,
    fee: confirmed.fee,
  };
  if (confirmed.rider) emitTo(`rider:${confirmed.rider}`, "waybill:new", ping);
  else emitTo("riders:open", "waybill:open", { ...ping, riderPayout: confirmed.riderPayout });
  return confirmed;
}

/** The client's confirm call: ask Paystack directly, never trust the browser. */
async function confirmWithPaystack(waybill) {
  if (waybill.status !== "awaiting_payment") return waybill;

  let verified;
  try {
    verified = await verifyTransaction(waybill.payment.reference);
  } catch (err) {
    console.error("Paystack verification failed:", err.message);
    throw new WaybillError("Could not verify the payment yet. Please try again in a moment.", 502);
  }
  if (["ongoing", "pending", "processing"].includes(verified.status)) {
    throw new WaybillError("Your payment is still being processed. Please wait a moment.", 409);
  }
  return confirmPayment(waybill, verified);
}

/** Rider moves a waybill along. Delivered ones pay the rider exactly once. */
async function advanceWaybill(riderId, waybillId, requested) {
  const waybill = await Waybill.findOne({ waybillId: String(waybillId).toUpperCase(), rider: riderId });
  if (!waybill) throw new WaybillError("Waybill not found.", 404);

  const allowed = RIDER_TRANSITIONS[waybill.status] || [];
  if (!allowed.includes(requested)) {
    throw new WaybillError(
      `A waybill that is "${waybill.status.replaceAll("_", " ")}" can't move to "${String(requested).replaceAll("_", " ")}".`,
    );
  }

  // A rider who backs out of an open-board waybill puts it back on the board
  // for someone else; the client keeps waiting and nobody is refunded.
  if (requested === "cancelled" && waybill.dispatch === "open") {
    waybill.rider = null;
    waybill.claimedAt = undefined;
    await waybill.save();
    emitTo("riders:open", "waybill:open", {
      waybillId: waybill.waybillId,
      pickup: waybill.pickup?.address,
      dropoff: waybill.dropoff?.address,
      fee: waybill.fee,
      riderPayout: waybill.riderPayout,
    });
    return waybill;
  }

  waybill.pushStatus(requested);
  if (requested === "cancelled") {
    waybill.cancelReason = "Cancelled by the rider";
    waybill.refundDue = true; // the client already paid
  }
  await waybill.save();

  if (requested === "delivered") {
    const claimed = await Waybill.findOneAndUpdate(
      { _id: waybill._id, riderCredited: { $ne: true } },
      { $set: { riderCredited: true } },
      { new: true },
    );
    if (claimed) {
      await recordCompletedJob(waybill.rider, {
        payout: waybill.riderPayout,
        pickedUpAt: waybill.pickedUpAt,
        deliveredAt: waybill.deliveredAt,
        waybill: waybill._id,
        label: `Waybill ${waybill.waybillId} delivered`,
      });
    }
  }
  return waybill;
}

/** Rider's current spot as { lat, lng }, or null if they've never shared one. */
function riderPoint(rider) {
  const c = rider?.currentLocation?.coordinates;
  if (!Array.isArray(c) || c.length !== 2) return null;
  const [lng, lat] = c;
  return isCoord(lat, lng) ? { lat, lng } : null;
}

/** The open board: paid waybills nobody has claimed yet, nearest pickup first when we know where the rider is. */
async function listOpenWaybills(rider) {
  const waybills = await Waybill.find({ dispatch: "open", rider: null, status: "created" })
    .sort("createdAt")
    .limit(60)
    .lean();
  const here = riderPoint(rider);
  const rows = waybills.map((w) => {
    const [lng, lat] = w.pickup?.location?.coordinates || [];
    return {
      waybillId: w.waybillId,
      pickup: w.pickup?.address,
      dropoff: w.dropoff?.address,
      size: w.package?.size,
      description: w.package?.description,
      distanceKm: w.distanceKm,
      fee: w.fee,
      riderPayout: w.riderPayout,
      createdAt: w.createdAt,
      pickupAwayKm: here && isCoord(lat, lng) ? Math.round(haversineKm(here.lat, here.lng, lat, lng) * 10) / 10 : null,
    };
  });
  return rows.sort((a, b) => (a.pickupAwayKm ?? Infinity) - (b.pickupAwayKm ?? Infinity) || a.createdAt - b.createdAt);
}

/** First approved rider to claim wins; the update only matches an unclaimed waybill. */
async function claimWaybill(riderDoc, waybillId) {
  if (!riderDoc.isApproved) throw new WaybillError("Your rider account isn't approved yet.", 403);
  if (!riderDoc.acceptingWaybills) throw new WaybillError("Turn on “Accept waybills” in your page settings first.", 409);

  const claimed = await Waybill.findOneAndUpdate(
    { waybillId: String(waybillId).toUpperCase(), dispatch: "open", rider: null, status: "created" },
    { $set: { rider: riderDoc._id, claimedAt: new Date() } },
    { new: true },
  );
  if (!claimed) throw new WaybillError("Someone else already took this waybill, or it was cancelled.", 409);
  return claimed;
}

/** The sender gives up on a waybill no rider has picked up yet. Refund goes to finance. */
async function cancelUnclaimed(waybillId) {
  const now = new Date();
  const cancelled = await Waybill.findOneAndUpdate(
    { waybillId: String(waybillId).toUpperCase(), dispatch: "open", rider: null, status: "created" },
    {
      $set: { status: "cancelled", cancelReason: "Cancelled by the sender before a rider took it", refundDue: true },
      $push: { statusHistory: { status: "cancelled", changedAt: now, note: "Cancelled by the sender" } },
    },
    { new: true },
  );
  if (!cancelled) {
    throw new WaybillError("This waybill can't be cancelled any more. A rider may already have taken it.", 409);
  }
  return cancelled;
}

/** Cancels open waybills that sat unclaimed past the window and flags them for refund. */
async function expireUnclaimedWaybills(now = new Date()) {
  const cutoff = new Date(now.getTime() - cfg.WAYBILL_CLAIM_WINDOW_MINS * 60000);
  const res = await Waybill.updateMany(
    { dispatch: "open", rider: null, status: "created", "payment.paidAt": { $lt: cutoff } },
    {
      $set: { status: "cancelled", cancelReason: "No rider was available in time", refundDue: true },
      $push: { statusHistory: { status: "cancelled", changedAt: now, note: "No rider claimed it in time" } },
    },
  );
  return res.modifiedCount || 0;
}

/** The public view: enough for a client to follow their parcel, nothing about the rider's account. */
function toPublicView(waybill, rider) {
  return {
    waybillId: waybill.waybillId,
    status: waybill.status,
    dispatch: waybill.dispatch || "direct",
    // Paid, and waiting on the open board for a rider to take it.
    searchingForRider: waybill.status === "created" && !waybill.rider,
    claimWindowMins: cfg.WAYBILL_CLAIM_WINDOW_MINS,
    package: waybill.package,
    pickup: { address: waybill.pickup?.address },
    dropoff: { address: waybill.dropoff?.address, contactName: waybill.dropoff?.contactName },
    distanceKm: waybill.distanceKm,
    fee: waybill.fee,
    paymentStatus: waybill.payment?.status,
    createdAt: waybill.createdAt,
    pickedUpAt: waybill.pickedUpAt,
    deliveredAt: waybill.deliveredAt,
    cancelReason: waybill.cancelReason,
    refundDue: waybill.refundDue && !waybill.refunded,
    timeline: (waybill.statusHistory || []).map((h) => ({ status: h.status, at: h.changedAt })),
    rider: rider
      ? {
          name: rider.user?.name || null,
          vehicleType: rider.vehicleType,
          publicCode: rider.publicCode,
          phone: rider.showPhone ? rider.user?.phone || null : null,
        }
      : null,
  };
}

module.exports = {
  WaybillError,
  RIDER_TRANSITIONS,
  quote,
  createWaybill,
  confirmPayment,
  confirmWithPaystack,
  advanceWaybill,
  toPublicView,
  findBookableRider,
  listOpenWaybills,
  claimWaybill,
  cancelUnclaimed,
  expireUnclaimedWaybills,
};
