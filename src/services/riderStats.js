const Rider = require("../models/Rider");
const Transaction = require("../models/Transaction");
const { ratingFromAverage, deliveryMinutes } = require("../utils/rating");

/**
 * Records one finished job (an order or a waybill) against a rider:
 * credits revenue + balance, bumps the delivery count, and refreshes the
 * average delivery time and rating.
 *
 * The caller must make sure each job is passed in only once (both Order and
 * Waybill have a `riderCredited` flag that is flipped atomically first).
 *
 * @param {ObjectId|string} riderId
 * @param {{ payout?: number, pickedUpAt?: Date, deliveredAt?: Date,
 *           order?: ObjectId, waybill?: ObjectId, label?: string }} job
 */
async function recordCompletedJob(riderId, job = {}) {
  const payout = Math.max(0, Number(job.payout) || 0);
  const minutes = deliveryMinutes(job.pickedUpAt, job.deliveredAt);

  const inc = { numDeliveries: 1, revenue: payout, balance: payout };
  if (minutes != null) {
    inc.totalDeliveryMinutes = minutes;
    inc.timedDeliveries = 1;
  }

  const rider = await Rider.findByIdAndUpdate(riderId, { $inc: inc }, { new: true });
  if (!rider) return null;

  if (minutes != null && rider.timedDeliveries > 0) {
    const avg = Math.round((rider.totalDeliveryMinutes / rider.timedDeliveries) * 10) / 10;
    const rating = ratingFromAverage(avg, rider.timedDeliveries);
    // Only write if no other delivery finished in the meantime; that one
    // will write fresher numbers than ours.
    await Rider.updateOne(
      { _id: rider._id, timedDeliveries: rider.timedDeliveries },
      { $set: { avgDeliveryMinutes: avg, rating } },
    );
    rider.avgDeliveryMinutes = avg;
    rider.rating = rating;
  }

  if (payout > 0) {
    try {
      await Transaction.create({
        type: "rider_earning",
        user: null,
        rider: rider._id,
        order: job.order || null,
        waybill: job.waybill || null,
        amount: payout,
        method: "wallet",
        status: "success",
        description: job.label || "Delivery earnings",
        confirmedAt: new Date(),
      });
    } catch (err) {
      // The money is already in the rider's balance; this row is bookkeeping.
      console.error("Could not record rider earning transaction:", err.message);
    }
  }
  return rider;
}

module.exports = { recordCompletedJob };
