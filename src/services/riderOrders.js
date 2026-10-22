const Order = require("../models/Order");
const Rider = require("../models/Rider");
const { recordCompletedJob } = require("./riderStats");
const { broadcastOrder } = require("./orderEvents");
const { awardReferralBonus } = require("./points");
const cfg = require("../config/business");

// The steps a rider takes on an assigned order.
const RIDER_FLOW = ["rider_assigned", "picked_up", "on_the_way", "delivered"];

class RiderOrderError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

/**
 * Finishes a delivered order: frees the rider's slot, credits their earnings
 * and stats exactly once, and (if configured) pays the referral bonus for the
 * customer's first completed order.
 */
async function completeDelivery(order) {
  if (order.rider) {
    await Rider.updateOne({ _id: order.rider }, { $pull: { currentOrders: order._id } });

    // Flip the flag first: only the request that wins this write credits the rider.
    const claimed = await Order.findOneAndUpdate(
      { _id: order._id, riderCredited: { $ne: true } },
      { $set: { riderCredited: true } },
      { new: true },
    );
    if (claimed) {
      await recordCompletedJob(order.rider, {
        payout: order.riderPayout,
        pickedUpAt: order.pickedUpAt,
        deliveredAt: order.deliveredAt,
        order: order._id,
        label: `Delivery payout, order #${String(order._id).slice(-4)}`,
      });
    }
  }

  if (cfg.REFERRAL_REQUIRES_FIRST_ORDER) {
    try {
      await awardReferralBonus(order.customer);
    } catch (err) {
      console.error("[referral] bonus after first order failed:", err.message);
    }
  }
}

/**
 * Moves one of the rider's orders to its next step (or to `requested`, which
 * must be that next step). Shared by the REST route and the socket handler so
 * both record timestamps and payouts the same way.
 */
async function advanceRiderOrder(riderId, orderId, requested) {
  const order = await Order.findOne({ _id: orderId, rider: riderId });
  if (!order) throw new RiderOrderError("Order not found for this rider", 404);

  const idx = RIDER_FLOW.indexOf(order.status);
  if (idx === -1 || idx === RIDER_FLOW.length - 1) {
    throw new RiderOrderError(`Order is not in an advanceable state (currently "${order.status}").`);
  }
  const next = RIDER_FLOW[idx + 1];
  if (requested && requested !== next) {
    throw new RiderOrderError(
      `An order that is "${order.status.replaceAll("_", " ")}" can't move to "${String(requested).replaceAll("_", " ")}".`,
    );
  }

  order.pushStatus(next);
  if (next === "delivered" && order.payment?.method === "cash_on_delivery") {
    order.payment.status = "paid";
  }
  await order.save();

  if (next === "delivered") await completeDelivery(order);
  await broadcastOrder(order);
  return order;
}

module.exports = { advanceRiderOrder, completeDelivery, RiderOrderError, RIDER_FLOW };
