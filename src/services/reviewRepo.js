const mongoose = require("mongoose");
const Review = require("../models/Review");

const toObjectId = (id) => new mongoose.Types.ObjectId(String(id));

/**
 * Ratings customers left for a vendor.
 *
 *   period       - average and number of ratings left inside [start, end), so the
 *                  rating card reflects what customers said in this timeframe
 *   previous     - the same for the comparison period
 *   distribution - all-time count per star (1-5), with the overall average
 *   recent       - the latest written reviews, newest first
 */
async function computeReviewStats(vendorId, { start, end, prevStart, prevEnd }) {
  const vendor = toObjectId(vendorId);

  const periodAvg = async (from, to) => {
    const [row] = await Review.aggregate([
      { $match: { vendor, createdAt: { $gte: from, $lt: to } } },
      { $group: { _id: null, avg: { $avg: "$rating" }, count: { $sum: 1 } } },
    ]);
    return { average: row ? Math.round(row.avg * 10) / 10 : null, count: row?.count ?? 0 };
  };

  const [period, previous, distributionRows, recent] = await Promise.all([
    periodAvg(start, end),
    periodAvg(prevStart, prevEnd),
    Review.aggregate([{ $match: { vendor } }, { $group: { _id: "$rating", count: { $sum: 1 } } }]),
    Review.find({ vendor })
      .sort({ createdAt: -1 })
      .limit(5)
      .select("rating comment createdAt customer")
      .populate("customer", "name")
      .lean(),
  ]);

  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let total = 0;
  let sum = 0;
  for (const row of distributionRows) {
    distribution[row._id] = row.count;
    total += row.count;
    sum += row._id * row.count;
  }

  return {
    period,
    previous,
    overall: { average: total ? Math.round((sum / total) * 10) / 10 : null, count: total, distribution },
    recent: recent.map((r) => ({
      id: String(r._id),
      rating: r.rating,
      comment: r.comment || "",
      author: shortName(r.customer?.name),
      createdAt: r.createdAt,
    })),
  };
}

// "Ada Obi" -> "Ada O.", the same masking customers' reviews get on the store page.
function shortName(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "Customer";
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

module.exports = { computeReviewStats, shortName };
