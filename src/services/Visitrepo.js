const mongoose = require("mongoose");
const VendorVisit = require("../models/Vendorvisit");

const toObjectId = (id) => new mongoose.Types.ObjectId(String(id));

/**
 * Store traffic for a vendor within [start, end).
 *
 *   visitors          - DISTINCT visitors who opened the store in the period (a
 *                       person who comes back on three days still counts once)
 *   views             - total visits across those days
 *   returningVisitors - visitors who opened the store on 2+ different days in
 *                       the period (a sign people like what they found)
 *
 * A visit counts toward the period it first happened in (`firstVisitAt`).
 */
async function computeVisitStats(vendorId, start, end) {
  const [result] = await VendorVisit.aggregate([
    {
      $match: {
        vendor: toObjectId(vendorId),
        firstVisitAt: { $gte: start, $lt: end },
      },
    },
    { $group: { _id: "$visitor", views: { $sum: "$views" }, days: { $sum: 1 } } },
    {
      $group: {
        _id: null,
        visitors: { $sum: 1 },
        views: { $sum: "$views" },
        returningVisitors: { $sum: { $cond: [{ $gt: ["$days", 1] }, 1, 0] } },
      },
    },
  ]);

  return result
    ? { visitors: result.visitors, views: result.views, returningVisitors: result.returningVisitors }
    : { visitors: 0, views: 0, returningVisitors: 0 };
}

/**
 * Traffic per chart bucket, so visits can be drawn next to orders. Visit rows
 * are one per (visitor, day), so a daily bucket's `visitors` is exactly the
 * distinct people that day; for an hourly bucket it is the people whose first
 * visit of the day fell in that hour.
 */
async function computeVisitBuckets(vendorId, start, end, boundaries) {
  return VendorVisit.aggregate([
    {
      $match: {
        vendor: toObjectId(vendorId),
        firstVisitAt: { $gte: start, $lt: end },
      },
    },
    {
      $bucket: {
        groupBy: "$firstVisitAt",
        boundaries,
        default: "other",
        output: {
          visitors: { $sum: 1 },
          views: { $sum: "$views" },
        },
      },
    },
  ]);
}

module.exports = { computeVisitStats, computeVisitBuckets };
