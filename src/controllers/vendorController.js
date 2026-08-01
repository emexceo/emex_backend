const asyncHandler = require("express-async-handler");
const Vendor = require("../models/Vendor");
const { uploadBuffer } = require("../utils/cloudinary");
const { geocodeAddress } = require("../utils/geocode");
const Order = require("../models/Order");
const Transaction = require("../models/Transaction");
const Review = require("../models/Review");
const mongoose = require("mongoose");

// @desc   Get vendors near a location, optionally filtered by type, sorted
//         by distance (default) or by a recommendation score.
// @route  GET /api/vendors?lng=..&lat=..&radiusKm=5&type=restaurant&sort=recommended&limit=8
// @access Public

// Mirrors the frontend's TABS type values exactly — restaurant, lounge,
// spot ("Local spot"), grocery, mall. Anything else is rejected rather than
// silently passed into the Mongo filter.
const VENDOR_TYPES = ["restaurant", "lounge", "spot", "grocery", "mall"];

const DEFAULT_RADIUS_KM = 10;
const MAX_RADIUS_KM = 50; // guards against someone passing radius=99999 and scanning the whole collection
const DEFAULT_LIMIT = 8; // matches the frontend's ROW_SIZE — no point shipping more than one row ever renders
const MAX_LIMIT = 50;

// Escapes regex metacharacters in free-text search so a query like
// "grill (" can't throw, and so someone can't slip in a pattern that's
// expensive to evaluate (basic ReDoS hardening) or that matches everything.
function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const getVendors = async (req, res) => {
  const { lat, lng, radius, type, search, sort, limit } = req.query;

  // --- Validate inputs up front; bad input is a 400, not a silent fallback ---
  if (type && !VENDOR_TYPES.includes(type)) {
    return res.status(400).json({
      message: `Invalid type "${type}". Must be one of: ${VENDOR_TYPES.join(", ")}.`,
    });
  }

  const latNum = lat !== undefined ? Number(lat) : undefined;
  const lngNum = lng !== undefined ? Number(lng) : undefined;
  const hasCoords = lat !== undefined && lng !== undefined;

  if (hasCoords && (!Number.isFinite(latNum) || !Number.isFinite(lngNum))) {
    return res.status(400).json({ message: "lat/lng must be valid numbers." });
  }
  if (hasCoords && (Math.abs(latNum) > 90 || Math.abs(lngNum) > 180)) {
    return res.status(400).json({ message: "lat/lng out of range." });
  }

  const radiusKm = Math.min(
    Math.max(Number(radius) > 0 ? Number(radius) : DEFAULT_RADIUS_KM, 0.1),
    MAX_RADIUS_KM,
  );

  const limitNum = Math.min(
    Math.max(Number(limit) > 0 ? Number(limit) : DEFAULT_LIMIT, 1),
    MAX_LIMIT,
  );

  const sortMode = sort === "recommended" ? "recommended" : "distance";

  // Non-geo filters, applied either inside the $geoNear stage's `query`
  // option or as a plain filter when there's no location to search from.
  const filters = {};
  if (type) filters.type = type;
  if (search)
    filters.businessName = { $regex: escapeRegex(search), $options: "i" };

  let vendors;

  if (hasCoords) {
    const pipeline = [
      {
        $geoNear: {
          near: {
            type: "Point",
            coordinates: [lngNum, latNum],
          },
          distanceField: "distanceMeters",
          maxDistance: radiusKm * 1000, // km → meters
          spherical: true,
          query: filters, // type/search applied here, before distance calc
        },
      },
      {
        // Round to 1 decimal so the UI isn't showing "3.284729km"
        $addFields: {
          distanceKm: {
            $round: [{ $divide: ["$distanceMeters", 1000] }, 1],
          },
        },
      },
    ];

    if (sortMode === "recommended") {
      pipeline.push(
        {
          // Blend rating and review volume into one score so a 5.0 from a
          // single review doesn't outrank a 4.6 from hundreds — and give
          // vendors with no reviews yet a small neutral baseline instead of
          // getting sorted to the very bottom by a null rating.
          $addFields: {
            recommendationScore: {
              $add: [
                { $multiply: [{ $ifNull: ["$rating", 3] }, 10] },
                {
                  $multiply: [
                    {
                      $min: [
                        { $ln: { $add: [{ $ifNull: ["$numReviews", 0] }, 1] } },
                        4, // caps review-volume influence so it can't dominate rating
                      ],
                    },
                    3,
                  ],
                },
                // Small nudge toward closer vendors so "recommended" still
                // leans local rather than surfacing a great spot at the
                // very edge of the radius over an equally good one nearby.
                { $multiply: [{ $subtract: [radiusKm, "$distanceKm"] }, 0.3] },
              ],
            },
          },
        },
        { $sort: { recommendationScore: -1 } },
        { $limit: limitNum },
        { $project: { distanceMeters: 0, recommendationScore: 0 } },
      );
    } else {
      pipeline.push(
        { $sort: { distanceKm: 1 } },
        { $limit: limitNum },
        { $project: { distanceMeters: 0 } },
      );
    }

    vendors = await Vendor.aggregate(pipeline);
  } else {
    // No coordinates — recommended just falls back to rating desc, distance
    // sort has nothing to sort by so it falls back to insertion order.
    const query = Vendor.find(filters).limit(limitNum);
    vendors = await (sortMode === "recommended"
      ? query.sort({ rating: -1 })
      : query);
  }

  res.json({ data: vendors });
};

// @desc   Get single vendor
// @route  GET /api/vendors/:id
// @access Public
const getVendorById = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findById(req.params.id);
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor not found");
  }
  res.json({ success: true, data: vendor });
});

// @desc   Get the vendor profile belonging to the logged-in vendor user
// @route  GET /api/vendors/me
// @access Private (vendor)
const getMyVendorProfile = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findOne({ owner: req.user._id });
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor profile not found");
  }
  res.json({ success: true, data: vendor });
});

// @desc   Update own vendor profile
// @route  PUT /api/vendors/me
// @access Private (vendor)
const updateMyVendorProfile = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findOne({ owner: req.user._id });
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor profile not found");
  }

  const allowedFields = [
    "businessName",
    "description",
    "logoUrl",
    "coverImageUrl",
    "categories",
    "address",
    "location",
    "contactPhone",
    "openingHours",
    "minOrderAmount",
    "deliveryFee",
    "avgPrepTimeMins",
  ];

  const addressChanged =
    req.body.address !== undefined && req.body.address !== vendor.address;

  allowedFields.forEach((field) => {
    if (req.body[field] !== undefined) vendor[field] = req.body[field];
  });

  // Re-geocode automatically whenever the address text changes, so the
  // vendor never has to think about coordinates at all — just the address.
  // Skip this if the client explicitly sent `location` itself (e.g. from a
  // "use my location" flow elsewhere), so we don't overwrite a more precise
  // GPS-derived pin with a coarser address lookup.
  if (addressChanged && req.body.location === undefined) {
    const coords = await geocodeAddress(req.body.address);
    if (coords) {
      vendor.location = {
        type: "Point",
        coordinates: [coords.lng, coords.lat], // GeoJSON order: [lng, lat]
      };
    }
    // If geocoding fails, we deliberately leave the previous location
    // untouched rather than nulling it out — an old, roughly-correct pin
    // is better than none for search/distance features.
  }

  await vendor.save();

  res.json({ success: true, data: vendor });
});

// @desc   Get the logged-in vendor's own open/closed status (lightweight —
// avoids fetching the full profile just to read one field)
// @route  GET /api/vendors/me/status
// @access Private (vendor)
const getMyOpenStatus = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findOne({ owner: req.user._id }).select("isOpen");

  if (!vendor) {
    res.status(404);
    throw new Error("Vendor profile not found");
  }

  res.json({ success: true, data: { isOpen: vendor.isOpen } });
});

// @desc   Toggle open/closed status
// @route  PATCH /api/vendors/me/status
// @access Private (vendor)
const toggleOpenStatus = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findOne({ owner: req.user._id });
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor profile not found");
  }
  vendor.isOpen =
    req.body.isOpen !== undefined ? req.body.isOpen : !vendor.isOpen;
  await vendor.save();
  res.json({ success: true, data: { isOpen: vendor.isOpen } });
});

// @desc   Upload/replace the vendor's logo image
// @route  POST /api/vendors/me/logo
// @access Private (vendor)
const uploadVendorLogo = asyncHandler(async (req, res) => {
  if (!req.file) {
    res.status(400);
    throw new Error("No image file was provided");
  }

  const vendor = await Vendor.findOne({ owner: req.user._id });
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor profile not found");
  }

  const result = await uploadBuffer(req.file.buffer, "ember/vendor-logos");
  vendor.profileImage = result.secure_url;
  await vendor.save();

  res.json({ success: true, data: { logoUrl: vendor.logoUrl } });
});

// @desc   Upload/replace the vendor's cover/banner image
// @route  POST /api/vendors/me/cover
// @access Private (vendor)
const uploadVendorCoverImage = asyncHandler(async (req, res) => {
  if (!req.file) {
    res.status(400);
    throw new Error("No image file was provided");
  }

  const vendor = await Vendor.findOne({ owner: req.user._id });
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor profile not found");
  }

  const result = await uploadBuffer(req.file.buffer, "ember/vendor-covers");
  vendor.bannerImage = result.secure_url;
  await vendor.save();

  res.json({ success: true, data: { coverImageUrl: vendor.coverImageUrl } });
});

const TIMEFRAMES = ["daily", "weekly", "monthly", "yearly"];

// Returns the current/previous date ranges to compare, plus the bucket
// shape (unit + count) used to build the performance chart for that range.
function getPeriodRange(timeframe) {
  const end = new Date();
  let start, bucketUnit, bucketCount;

  switch (timeframe) {
    case "daily":
      bucketUnit = "hour";
      bucketCount = 6; // 4-hour buckets across the last 24h
      start = new Date(end.getTime() - 24 * 60 * 60 * 1000);
      break;
    case "monthly":
      bucketUnit = "week";
      bucketCount = 4;
      start = new Date(end.getTime() - 28 * 24 * 60 * 60 * 1000);
      break;
    case "yearly":
      bucketUnit = "month";
      bucketCount = 12;
      start = new Date(end.getFullYear() - 1, end.getMonth(), end.getDate());
      break;
    case "weekly":
    default:
      bucketUnit = "day";
      bucketCount = 7;
      start = new Date(end.getTime() - 7 * 24 * 60 * 60 * 1000);
  }

  const spanMs = end.getTime() - start.getTime();
  const prevEnd = start;
  const prevStart = new Date(start.getTime() - spanMs);

  return { start, end, prevStart, prevEnd, bucketUnit, bucketCount };
}

function formatBucketLabel(date, unit) {
  if (unit === "hour") {
    return date
      .toLocaleTimeString("en-US", { hour: "numeric", hour12: true })
      .replace(" ", "");
  }
  if (unit === "week") {
    return `Wk ${Math.ceil(date.getDate() / 7)}`;
  }
  if (unit === "month") {
    return date.toLocaleDateString("en-US", { month: "short" });
  }
  return date.toLocaleDateString("en-US", { weekday: "short" }); // day
}

function buildBucketBoundaries(start, end, unit, count) {
  const stepMs = (end.getTime() - start.getTime()) / count;
  const boundaries = [];
  for (let i = 0; i < count; i++) {
    const bStart = new Date(start.getTime() + i * stepMs);
    const bEnd = new Date(start.getTime() + (i + 1) * stepMs);
    boundaries.push({
      start: bStart,
      end: bEnd,
      label: formatBucketLabel(bStart, unit),
    });
  }
  return boundaries;
}

// One decimal place, sensible when there's no prior-period baseline.
function pctChange(current, previous) {
  if (!previous) return current > 0 ? 100 : 0;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

function mapOrderStatus(status) {
  if (status === "completed") return "completed";
  if (["preparing", "ready", "out_for_delivery"].includes(status))
    return "in-progress";
  return "pending";
}

async function computePeriodStats(vendorId, start, end) {
  const [orderAgg] = await Order.aggregate([
    {
      $match: {
        vendor: vendorId,
        status: "completed",
        createdAt: { $gte: start, $lt: end },
      },
    },
    {
      $group: {
        _id: null,
        revenue: { $sum: "$total" },
        orders: { $sum: 1 },
        customers: { $addToSet: "$customer" },
      },
    },
  ]);

  const [ratingAgg] = await Review.aggregate([
    { $match: { vendor: vendorId, createdAt: { $gte: start, $lt: end } } },
    { $group: { _id: null, avgRating: { $avg: "$rating" } } },
  ]);

  return {
    revenue: orderAgg?.revenue || 0,
    orders: orderAgg?.orders || 0,
    customers: orderAgg?.customers?.length || 0,
    rating: ratingAgg?.avgRating ?? null,
  };
}

// Fetches raw completed orders once for the period and buckets them in JS —
// simpler and plenty fast at per-vendor scale, versus a date-math-heavy
// aggregation pipeline for what's a handful of buckets.
async function computePerformanceSeries(vendorId, start, end, boundaries) {
  const orders = await Order.find({
    vendor: vendorId,
    status: "completed",
    createdAt: { $gte: start, $lt: end },
  })
    .select("total createdAt")
    .lean();

  const revenue = new Array(boundaries.length).fill(0);
  const ordersCount = new Array(boundaries.length).fill(0);

  for (const order of orders) {
    const idx = boundaries.findIndex(
      (b) => order.createdAt >= b.start && order.createdAt < b.end,
    );
    if (idx === -1) continue;
    revenue[idx] += order.total;
    ordersCount[idx] += 1;
  }

  return {
    labels: boundaries.map((b) => b.label),
    revenue: revenue.map((v) => Math.round(v * 100) / 100),
    orders: ordersCount,
  };
}

const getVendorAnalytics = async (req, res) => {
  try {
    const vendorDoc = await Vendor.findOne({ owner: req.user._id }).select(
      "_id",
    );
    if (!vendorDoc) {
      return res.status(404).json({ message: "Vendor profile not found." });
    }
    const vendorId = vendorDoc._id;
    console.log(vendorId)
    const timeframe = TIMEFRAMES.includes(req.query.timeframe)
      ? req.query.timeframe
      : "weekly";

    const { start, end, prevStart, prevEnd, bucketUnit, bucketCount } =
      getPeriodRange(timeframe);
    const boundaries = buildBucketBoundaries(
      start,
      end,
      bucketUnit,
      bucketCount,
    );

    const [
      current,
      previous,
      performanceData,
      walletTx,
      walletTotals,
      recentOrdersRaw,
      newCustomerAgg,
      prepTimeAgg,
    ] = await Promise.all([
      computePeriodStats(vendorId, start, end),
      computePeriodStats(vendorId, prevStart, prevEnd),
      computePerformanceSeries(vendorId, start, end, boundaries),
      Transaction.find({ vendor: vendorId })
        .sort({ createdAt: -1 })
        .limit(5)
        .lean(),
      Transaction.aggregate([
        { $match: { vendor: vendorId } },
        {
          $group: {
            _id: "$status",
            net: {
              $sum: {
                $cond: [
                  { $eq: ["$type", "credit"] },
                  "$amount",
                  { $multiply: ["$amount", -1] },
                ],
              },
            },
          },
        },
      ]),
      Order.find({ vendor: vendorId })
        .sort({ createdAt: -1 })
        .limit(4)
        .populate("customer", "name")
        .lean(),
      // "New customers" = customers whose first-ever completed order with
      // this vendor falls inside the current period.
      Order.aggregate([
        { $match: { vendor: vendorId, status: "completed" } },
        { $group: { _id: "$customer", firstOrder: { $min: "$createdAt" } } },
        { $match: { firstOrder: { $gte: start, $lt: end } } },
        { $count: "count" },
      ]),
      Order.aggregate([
        {
          $match: {
            vendor: vendorId,
            status: "completed",
            createdAt: { $gte: start, $lt: end },
            "statusTimestamps.preparing": { $exists: true },
            "statusTimestamps.ready": { $exists: true },
          },
        },
        {
          $group: {
            _id: null,
            avgMinutes: {
              $avg: {
                $divide: [
                  {
                    $subtract: [
                      "$statusTimestamps.ready",
                      "$statusTimestamps.preparing",
                    ],
                  },
                  60000,
                ],
              },
            },
          },
        },
      ]),
    ]);

    const settled = walletTotals.find((g) => g._id === "settled")?.net || 0;
    const pending = walletTotals.find((g) => g._id === "pending")?.net || 0;
    const balance = settled;
    const available = balance - Math.max(pending, 0);
    const avgOrderValue =
      current.orders > 0 ? current.revenue / current.orders : 0;

    res.json({
      data: {
        stats: {
          revenue: {
            label: "Total revenue",
            total: Math.round(current.revenue * 100) / 100,
            change: pctChange(current.revenue, previous.revenue),
            trend: current.revenue >= previous.revenue ? "up" : "down",
          },
          orders: {
            label: "Total orders",
            total: current.orders,
            change: pctChange(current.orders, previous.orders),
            trend: current.orders >= previous.orders ? "up" : "down",
          },
          customers: {
            label: "Active customers",
            total: current.customers,
            change: pctChange(current.customers, previous.customers),
            trend: current.customers >= previous.customers ? "up" : "down",
          },
          rating: {
            label: "Average rating",
            total:
              current.rating != null
                ? Math.round(current.rating * 10) / 10
                : previous.rating || 0,
            // Absolute star difference, not a percentage — the frontend
            // renders this one with a "★" suffix instead of "%".
            change:
              current.rating != null && previous.rating != null
                ? Math.round((current.rating - previous.rating) * 10) / 10
                : 0,
            trend:
              (current.rating || 0) >= (previous.rating || 0) ? "up" : "down",
            unit: "stars",
          },
        },
        wallet: {
          balance: Math.round(balance * 100) / 100,
          pending: Math.round(pending * 100) / 100,
          available: Math.round(available * 100) / 100,
          transactions: walletTx.map((t) => ({
            id: t._id,
            type: t.type,
            amount: t.amount,
            description: t.description,
            date: t.createdAt,
          })),
        },
        performanceData,
        recentOrders: recentOrdersRaw.map((o) => ({
          id: `#${String(o._id).slice(-4)}`,
          customer: o.customer?.name || "Customer",
          items: o.items?.length || 0,
          total: o.pricing.itemsTotal,
          status: o.status,
          time: o.createdAt,
        })),
        quickStats: {
          avgOrderValue: Math.round(avgOrderValue * 100) / 100,
          newCustomers: newCustomerAgg[0]?.count || 0,
          rating:
            current.rating != null ? Math.round(current.rating * 10) / 10 : 0,
          avgPrepTimeMinutes: prepTimeAgg[0]
            ? Math.round(prepTimeAgg[0].avgMinutes)
            : null,
        },
      },
    });
  } catch (err) {
    res
      .status(500)
      .json({ message: "Could not load analytics.", error: err.message });
  }
};

// @desc   Admin: approve a vendor
// @route  PATCH /api/vendors/:id/approve
// @access Private (admin)
const approveVendor = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findByIdAndUpdate(
    req.params.id,
    { isApproved: true },
    { new: true },
  );
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor not found");
  }
  res.json({ success: true, data: vendor });
});

module.exports = {
  getVendors,
  getVendorById,
  getMyVendorProfile,
  updateMyVendorProfile,
  toggleOpenStatus,
  getMyOpenStatus,
  uploadVendorLogo,
  uploadVendorCoverImage,
  getVendorAnalytics,
  approveVendor,
};
