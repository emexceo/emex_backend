const asyncHandler = require("express-async-handler");
const Vendor = require("../models/Vendor");
const { uploadBuffer } = require("../utils/cloudinary");
const { geocodeAddress } = require("../utils/geocode");
const { isValidTimeframe } = require("../services/period");
const {
  getVendorAnalytics,
  getVendorOrderHistory,
  getVendorWalletHistory,
  exportVendorOrdersCsv,
} = require("../services/analystics");
const { askAssistant, getAssistantStatus, AIError } = require("../services/vendorAI");
const analyticsCache = require("../services/cache");
const {
  VENDOR_TYPES,
  OFFERING_VALUES,
  cleanTags,
  resolveBusiness,
  publicMeta,
} = require("../config/vendorCategories");

// @desc   Get vendors near a location, optionally filtered by type, sorted
//         by distance (default) or by a recommendation score.
// @route  GET /api/vendors?lng=..&lat=..&radiusKm=5&type=restaurant&sort=recommended&limit=8
// @access Public

// The allowed types come from config/vendorCategories.js (also served to the
// client at GET /api/vendors/meta). Anything else is rejected rather than
// silently passed into the Mongo filter.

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
  const { lat, lng, radius, type, search, sort, limit, offering } = req.query;

  // --- Validate inputs up front; bad input is a 400, not a silent fallback ---
  if (type && !VENDOR_TYPES.includes(type)) {
    return res.status(400).json({
      message: `Invalid type "${type}". Must be one of: ${VENDOR_TYPES.join(", ")}.`,
    });
  }

  if (offering && !OFFERING_VALUES.includes(offering)) {
    return res.status(400).json({
      message: `Invalid offering "${offering}". Must be one of: ${OFFERING_VALUES.join(", ")}.`,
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
  if (offering) {
    // "services" matches stores that take bookings (services-only AND both);
    // "products" matches stores that sell items. Older vendors have no
    // offering stored and count as products.
    filters.offering =
      offering === "services"
        ? { $in: ["services", "both"] }
        : offering === "products"
          ? { $in: ["products", "both", null] }
          : offering;
  }
  if (search) {
    // Matches the store name or any of its sub-categories ("Braiding", "Jollof").
    const rx = { $regex: escapeRegex(String(search).slice(0, 80)), $options: "i" };
    filters.$or = [{ businessName: rx }, { categories: rx }];
  }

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

// @desc   The business types, offerings and suggested tags the server accepts
// @route  GET /api/vendors/meta
// @access Public
const getVendorMeta = (req, res) => {
  res.set("Cache-Control", "public, max-age=300");
  res.json({ success: true, data: publicMeta() });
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
    "address",
    "location",
    "contactPhone",
    "openingHours",
    "minOrderAmount",
    "deliveryFee",
    "avgPrepTimeMins",
  ];

  // Business kind: validated together, because which offerings make sense
  // depends on the type (a repair shop can't be "products only").
  if (req.body.type !== undefined || req.body.offering !== undefined) {
    try {
      const next = resolveBusiness(req.body.type ?? vendor.type, req.body.offering ?? vendor.offering);
      vendor.type = next.type;
      vendor.offering = next.offering;
    } catch (err) {
      res.status(400);
      throw err;
    }
  }
  if (req.body.categories !== undefined) {
    try {
      vendor.categories = cleanTags(req.body.categories);
    } catch (err) {
      res.status(400);
      throw err;
    }
  }

  if (req.body.whatsappNumber !== undefined) {
    const digits = String(req.body.whatsappNumber).replace(/\D/g, "");
    // 0801… (local) -> 234801…; anything else must already be international.
    const normalised = digits.startsWith("0") ? `234${digits.slice(1)}` : digits;
    if (normalised && (normalised.length < 10 || normalised.length > 15)) {
      res.status(400);
      throw new Error("Enter a valid WhatsApp number, e.g. 0801 234 5678.");
    }
    vendor.whatsappNumber = normalised;
  }

  if (req.body.bookingSettings && typeof req.body.bookingSettings === "object") {
    const b = req.body.bookingSettings;
    const num = (v, min, max, fallback) => {
      const n = Math.round(Number(v));
      return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
    };
    const cur = vendor.bookingSettings?.toObject?.() || vendor.bookingSettings || {};
    vendor.bookingSettings = {
      slotIntervalMins: num(b.slotIntervalMins, 5, 240, cur.slotIntervalMins ?? 30),
      capacityPerSlot: num(b.capacityPerSlot, 1, 200, cur.capacityPerSlot ?? 1),
      minNoticeMins: num(b.minNoticeMins, 0, 7 * 24 * 60, cur.minNoticeMins ?? 60),
      maxAdvanceDays: num(b.maxAdvanceDays, 1, 180, cur.maxAdvanceDays ?? 30),
      maxPartySize: num(b.maxPartySize, 1, 500, cur.maxPartySize ?? 10),
      autoConfirm: b.autoConfirm === undefined ? !!cur.autoConfirm : b.autoConfirm === true || b.autoConfirm === "true",
    };
  }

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
  analyticsCache.invalidateVendor(vendor._id);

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
  analyticsCache.invalidateVendor(vendor._id);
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

// Resolves the logged-in vendor's id. The vendor is ALWAYS derived from
// `req.user._id`: it is never read from req.query/req.params/req.body, so there
// is no code path that lets a caller pass someone else's vendorId.
async function requireOwnVendorId(req, res) {
  const vendorDoc = await Vendor.findOne({ owner: req.user._id }).select("_id").lean();
  if (!vendorDoc) {
    res.status(404).json({ success: false, message: "Vendor profile not found." });
    return null;
  }
  return vendorDoc._id;
}

const parsePage = (value) => Math.max(1, Math.min(parseInt(value, 10) || 1, 1000));
const parseLimit = (value, fallback = 15, max = 50) => Math.max(1, Math.min(parseInt(value, 10) || fallback, max));

function sendAnalyticsError(res, label, req, err) {
  // Structured internal log — includes context needed to debug, never sent to the client.
  console.error(`${label} failed`, { userId: req.user?._id, query: req.query, error: err });
  return res.status(500).json({ success: false, message: "Could not load your analytics. Please try again." });
}

/**
 * GET /vendors/me/analytics?timeframe=daily|weekly|monthly
 *
 * Security (objective #18):
 *  - vendorId comes from the login (see requireOwnVendorId).
 *  - `timeframe` is validated against a strict allow-list before it ever
 *    reaches date-math or a query; invalid values fall back to a safe
 *    default rather than being rejected with details that could aid probing.
 */
async function getVendorAnalyticsHandler(req, res) {
  try {
    const vendorId = await requireOwnVendorId(req, res);
    if (!vendorId) return;

    const timeframe = isValidTimeframe(req.query.timeframe) ? req.query.timeframe : "weekly";
    const analytics = await getVendorAnalytics(vendorId, timeframe);

    // Per-vendor, always-changing numbers: never let a browser or proxy reuse them.
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, ...analytics });
  } catch (err) {
    return sendAnalyticsError(res, "getVendorAnalytics", req, err);
  }
}

/** GET /vendors/me/analytics/orders?timeframe=all|daily|weekly|monthly&status=all|completed|active|cancelled|<status>&page=1&limit=15 */
async function getVendorOrderHistoryHandler(req, res) {
  try {
    const vendorId = await requireOwnVendorId(req, res);
    if (!vendorId) return;

    const history = await getVendorOrderHistory(vendorId, {
      timeframe: String(req.query.timeframe || "all"),
      status: String(req.query.status || "all"),
      page: parsePage(req.query.page),
      limit: parseLimit(req.query.limit),
    });
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, data: history });
  } catch (err) {
    return sendAnalyticsError(res, "getVendorOrderHistory", req, err);
  }
}

/** GET /vendors/me/wallet: balance, pending, available and the latest movements (orders, bookings, withdrawals). */
async function getVendorWalletHandler(req, res) {
  try {
    const vendorId = await requireOwnVendorId(req, res);
    if (!vendorId) return;
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, data: await require("../services/walletService").getWalletView(vendorId) });
  } catch (err) {
    return sendAnalyticsError(res, "getVendorWallet", req, err);
  }
}

/** GET /vendors/me/wallet/transactions?type=all|order_payment|withdrawal&page=1&limit=15 */
async function getVendorWalletHistoryHandler(req, res) {
  try {
    const vendorId = await requireOwnVendorId(req, res);
    if (!vendorId) return;

    const type = ["order_payment", "withdrawal"].includes(req.query.type) ? req.query.type : "all";
    const history = await getVendorWalletHistory(vendorId, {
      type,
      page: parsePage(req.query.page),
      limit: parseLimit(req.query.limit),
    });
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, data: history });
  } catch (err) {
    return sendAnalyticsError(res, "getVendorWalletHistory", req, err);
  }
}

/** GET /vendors/me/analytics/export?timeframe=all|daily|weekly|monthly&status=all|... — a CSV download. */
async function exportVendorOrdersHandler(req, res) {
  try {
    const vendorId = await requireOwnVendorId(req, res);
    if (!vendorId) return;

    const timeframe = String(req.query.timeframe || "weekly");
    const { csv, count, truncated } = await exportVendorOrdersCsv(vendorId, {
      timeframe,
      status: String(req.query.status || "all"),
    });

    const day = new Date().toISOString().slice(0, 10);
    res.set({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="ember-orders-${timeframe.replace(/[^a-z]/g, "") || "all"}-${day}.csv"`,
      "Cache-Control": "no-store",
      "Access-Control-Expose-Headers": "Content-Disposition, X-Export-Count, X-Export-Truncated",
      "X-Export-Count": String(count),
      "X-Export-Truncated": String(truncated),
    });
    return res.send(csv);
  } catch (err) {
    return sendAnalyticsError(res, "exportVendorOrders", req, err);
  }
}

// ---------------------------------------------------------------------------
// AI business assistant
// ---------------------------------------------------------------------------

/** GET /vendors/me/ai/status — is the assistant on, and what is worth asking right now. */
async function getAIStatusHandler(req, res) {
  try {
    const vendorId = await requireOwnVendorId(req, res);
    if (!vendorId) return;
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, data: await getAssistantStatus(vendorId) });
  } catch (err) {
    return sendAnalyticsError(res, "getAIStatus", req, err);
  }
}

/**
 * POST /vendors/me/ai/chat   body: { messages: [{ role: "user"|"assistant", content }] }
 * The messages are the conversation so far, ending with the new question.
 */
async function aiChatHandler(req, res) {
  try {
    const vendorId = await requireOwnVendorId(req, res);
    if (!vendorId) return;

    const result = await askAssistant(vendorId, req.body?.messages);
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, data: { reply: result.reply, stopReason: result.stopReason } });
  } catch (err) {
    if (err instanceof AIError) {
      return res.status(err.statusCode).json({ success: false, message: err.message, code: err.code });
    }
    console.error("aiChat failed", { userId: req.user?._id, error: err });
    return res.status(500).json({ success: false, message: "The assistant ran into a problem. Please try again." });
  }
}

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
  getVendorMeta,
  getVendorById,
  getMyVendorProfile,
  updateMyVendorProfile,
  toggleOpenStatus,
  getMyOpenStatus,
  uploadVendorLogo,
  uploadVendorCoverImage,
  getVendorAnalyticsHandler,
  getVendorOrderHistoryHandler,
  getVendorWalletHistoryHandler,
  getVendorWalletHandler,
  exportVendorOrdersHandler,
  getAIStatusHandler,
  aiChatHandler,
  approveVendor,
};


