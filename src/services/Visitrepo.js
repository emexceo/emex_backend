const mongoose = require("mongoose");
const VendorVisit = require("../models/Vendorvisit");

const toObjectId = (id) => new mongoose.Types.ObjectId(String(id));

/**
 * Store traffic for a vendor within [start, end).
 *
 *   visitors - DISTINCT visitors who opened the store in the period (a
 *              person who comes back on three days still counts once)
 *   views    - total visits across those days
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
    { $group: { _id: "$visitor", views: { $sum: "$views" } } },
    {
      $group: {
        _id: null,
        visitors: { $sum: 1 },
        views: { $sum: "$views" },
      },
    },
  ]);

  return result
    ? { visitors: result.visitors, views: result.views }
    : { visitors: 0, views: 0 };
}

module.exports = { computeVisitStats };