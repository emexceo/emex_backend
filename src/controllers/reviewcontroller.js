const mongoose = require("mongoose");
const asyncHandler = require("express-async-handler"); // or whatever wrapper your other controllers use
const Vendor = require("../models/Vendor");
const Order = require("../models/Order");
const Review = require("../models/Review");
const { COMPLETED_FILTER } = require("../services/orderRepo");
const analyticsCache = require("../services/cache");

const MAX_PAGE_SIZE = 30;

const round1 = (n) => Math.round(n * 10) / 10;

const BLOCKED_MESSAGES = {
  own_store: "You can't rate your own store.",
  order_in_progress: "You can rate this store once your order has been delivered.",
  no_order: "Only customers who have ordered from this store can rate it.",
};

// "Ada Obi" -> "Ada O." so reviews don't expose customers' full names.
function displayName(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "Customer";
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

function shapeReview(review, customerName) {
  return {
    id: review._id,
    rating: review.rating,
    comment: review.comment || "",
    author: displayName(customerName),
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
  };
}

async function findApprovedVendor(req, res) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    res.status(404);
    throw new Error("Vendor not found.");
  }
  const vendor = await Vendor.findOne({ _id: id }).select(
    "_id owner",
  );
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor not found.");
  }
  return vendor;
}

/** Average, total and per-star counts for a vendor, straight from the reviews. */
async function getSummary(vendorId) {
  const rows = await Review.aggregate([
    { $match: { vendor: new mongoose.Types.ObjectId(String(vendorId)) } },
    { $group: { _id: "$rating", count: { $sum: 1 } } },
  ]);

  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let total = 0;
  let sum = 0;
  for (const row of rows) {
    distribution[row._id] = row.count;
    total += row.count;
    sum += row._id * row.count;
  }

  return {
    average: total ? round1(sum / total) : 0,
    count: total,
    distribution,
  };
}

/**
 * Recomputes the vendor's rating from scratch and stores it on the vendor, so
 * the store cards, the store page and the vendor dashboard all show the same
 * number. Recomputing (rather than adding to a running total) means it can
 * never drift out of sync.
 */
async function refreshVendorRating(vendorId) {
  const summary = await getSummary(vendorId);
  await Vendor.updateOne(
    { _id: vendorId },
    { $set: { rating: summary.average, numReviews: summary.count } },
  );
  return summary;
}

/**
 * Who may rate a store: a logged-in customer with at least one COMPLETED
 * order from it (delivered, or picked up for pickup orders). Checked here on
 * the server against the orders collection; the page only hides the form for
 * convenience and can't grant the right.
 *
 * To allow rating after any paid order instead, swap COMPLETED_FILTER below
 * for { status: { $ne: "cancelled" } }.
 */
async function getEligibility(userId, vendor) {
  if (String(vendor.owner) === String(userId)) {
    return { eligible: false, reason: "own_store" };
  }

  const completed = await Order.findOne({
    customer: userId,
    vendor: vendor._id,
    ...COMPLETED_FILTER,
  })
    .select("_id")
    .sort({ createdAt: -1 })
    .lean();
  if (completed) return { eligible: true, orderId: completed._id };

  const inProgress = await Order.exists({
    customer: userId,
    vendor: vendor._id,
    status: { $ne: "cancelled" },
  });
  return { eligible: false, reason: inProgress ? "order_in_progress" : "no_order" };
}

// @desc   A store's ratings: summary plus a page of reviews
// @route  GET /api/vendors/:id/reviews?page=1&limit=10
// @access Public
const getVendorReviews = asyncHandler(async (req, res) => {
  const vendor = await findApprovedVendor(req, res);

  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(
    Math.max(parseInt(req.query.limit, 10) || 10, 1),
    MAX_PAGE_SIZE,
  );

  const [reviews, summary] = await Promise.all([
    Review.find({ vendor: vendor._id })
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate("customer", "name")
      .lean(),
    getSummary(vendor._id),
  ]);

  res.json({
    success: true,
    data: {
      summary,
      reviews: reviews.map((r) => shapeReview(r, r.customer?.name)),
      pagination: { page, pages: Math.max(1, Math.ceil(summary.count / limit)) },
    },
  });
});

// @desc   Can the logged-in customer rate this store, and what have they already said?
// @route  GET /api/vendors/:id/reviews/me
// @access Private
const getMyReviewStatus = asyncHandler(async (req, res) => {
  const vendor = await findApprovedVendor(req, res);

  const [eligibility, mine] = await Promise.all([
    getEligibility(req.user._id, vendor),
    Review.findOne({ vendor: vendor._id, customer: req.user._id }).lean(),
  ]);

  res.json({
    success: true,
    data: {
      canReview: eligibility.eligible,
      message: eligibility.eligible ? null : BLOCKED_MESSAGES[eligibility.reason],
      review: mine ? { rating: mine.rating, comment: mine.comment || "" } : null,
    },
  });
});

async function saveReview(filter, update) {
  const options = {
    upsert: true,
    new: true,
    setDefaultsOnInsert: true,
    runValidators: true,
  };
  try {
    return await Review.findOneAndUpdate(filter, update, options);
  } catch (err) {
    // Two first-time saves raced; the row exists now, so update it instead.
    if (err.code === 11000) return Review.findOneAndUpdate(filter, update, options);
    throw err;
  }
}

// @desc   Rate a store (creates your rating, or updates the one you already left)
// @route  PUT /api/vendors/:id/reviews
// @body   { rating: 1-5, comment?: string }
// @access Private (customers with a completed order from this store)
const upsertReview = asyncHandler(async (req, res) => {
  const vendor = await findApprovedVendor(req, res);

  const rating = Number(req.body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    res.status(400);
    throw new Error("Choose a rating from 1 to 5 stars.");
  }
  const comment = String(req.body.comment ?? "").trim();
  if (comment.length > 500) {
    res.status(400);
    throw new Error("Please keep your comment under 500 characters.");
  }

  const eligibility = await getEligibility(req.user._id, vendor);
  if (!eligibility.eligible) {
    res.status(403);
    throw new Error(BLOCKED_MESSAGES[eligibility.reason]);
  }

  const review = await saveReview(
    { vendor: vendor._id, customer: req.user._id },
    { $set: { rating, comment, order: eligibility.orderId } },
  );
  const summary = await refreshVendorRating(vendor._id);
  analyticsCache.invalidateVendor(vendor._id); // the vendor's rating card should show this right away

  res.json({
    success: true,
    message: "Thanks for rating this store!",
    data: { review: shapeReview(review, req.user.name), summary },
  });
});

module.exports = { getVendorReviews, getMyReviewStatus, upsertReview };