const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const Vendor = require("../models/Vendor");
const VendorVisit = require("../models/Vendorvisit");

const BOT_PATTERN =
  /bot|crawler|spider|crawling|preview|facebookexternalhit|slurp|headless/i;
const VISITOR_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

// Visits are bucketed by calendar day in Lagos time (UTC+1, no daylight
// saving), so "today" on the dashboard matches the vendor's day. The offset
// lives in services/period.js so analytics and tracking always agree.
const { businessDayKey: businessDay } = require("../services/period");

// The page is public, but if the visitor happens to be logged in we can tell
// when it's the vendor looking at their own store and not count that.
function getRequestUserId(req) {
  try {
    const header = req.headers.authorization || "";
    if (!header.startsWith("Bearer ")) return null;
    return jwt.verify(header.slice(7), process.env.JWT_SECRET).id ?? null;
  } catch {
    return null;
  }
}

async function recordVisit(vendorId, visitorId, now) {
  const filter = { vendor: vendorId, visitor: visitorId, day: businessDay(now) };
  const update = {
    $inc: { views: 1 },
    $set: { lastVisitAt: now },
    $setOnInsert: { firstVisitAt: now },
  };

  try {
    await VendorVisit.updateOne(filter, update, { upsert: true });
  } catch (err) {
    // Two first-visits of the day raced; the row exists now, so just count it.
    if (err.code !== 11000) throw err;
    await VendorVisit.updateOne(filter, update);
  }
}

// @desc   Record a visit to a vendor's storefront
// @route  POST /api/vendors/:id/visit
// @body   { visitorId: string }
// @access Public
//
// Always answers 204 (or 400 for malformed input) so tracking can never
// break the page or be used to probe which vendors exist.
const trackVisit = async (req, res) => {
  try {
    const { id } = req.params;
    const visitorId = String(req.body?.visitorId || "");

    if (!mongoose.isValidObjectId(id) || !VISITOR_ID_PATTERN.test(visitorId)) {
      return res.sendStatus(400);
    }

    // Crawlers and link-preview fetchers aren't customers.
    if (BOT_PATTERN.test(req.get("user-agent") || "")) {
      return res.sendStatus(204);
    }

    const vendor = await Vendor.findOne({ _id: id})
      .select("_id owner")
      .lean();
    if (!vendor) return res.sendStatus(204);

    // Don't count the vendor browsing their own store.
    const userId = getRequestUserId(req);
    if (userId && String(vendor.owner) === String(userId)) {
      return res.sendStatus(204);
    }

    await recordVisit(vendor._id, visitorId, new Date());
    return res.sendStatus(204);
  } catch (err) {
    console.error("trackVisit failed:", err.message);
    return res.sendStatus(204);
  }
};

module.exports = { trackVisit };