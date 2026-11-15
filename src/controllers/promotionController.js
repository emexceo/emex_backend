const asyncHandler = require("express-async-handler");
const mongoose = require("mongoose");
const Promotion = require("../models/Promotion");
const Vendor = require("../models/Vendor");
const { uploadBuffer } = require("../utils/cloudinary");
const cfg = require("../config/business");
const {
  PromotionError,
  createPromotion,
  confirmWithPaystack,
  listLive,
  toSlide,
  toOwnerView,
} = require("../services/promotionService");

const withStatus = (res, err, fallback = 400) => {
  res.status(err.statusCode || fallback);
  return err;
};

const ownVendor = async (req, res) => {
  const vendor = await Vendor.findOne({ owner: req.user._id });
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor profile not found");
  }
  return vendor;
};

const ownPromotion = async (req, res, vendor) => {
  const promotion = mongoose.isValidObjectId(req.params.id)
    ? await Promotion.findOne({ _id: req.params.id, vendor: vendor._id })
    : null;
  if (!promotion) {
    res.status(404);
    throw new Error("Promotion not found");
  }
  return promotion;
};

// @desc   The plans a store can buy
// @route  GET /api/promotions/plans
// @access Public
const getPlans = (req, res) => {
  res.set("Cache-Control", "public, max-age=300");
  res.json({
    success: true,
    data: cfg.BILLBOARD_PLANS.map((p) => ({ id: p.id, label: p.label, days: p.days, priceNgn: p.priceNgn })),
  });
};

// @desc   The slides on the homepage billboard, in rotation order
// @route  GET /api/promotions/billboard
// @access Public
const getBillboard = asyncHandler(async (req, res) => {
  const live = await listLive();
  res.set("Cache-Control", "public, max-age=30");
  res.json({ success: true, data: { intervalMs: cfg.BILLBOARD_ROTATE_MS, slides: live.map(toSlide) } });
});

// @desc   Count a view or a click on a live slide
// @route  POST /api/promotions/:id/view | /click
// @access Public (rate limited)
const countEvent = (field) =>
  asyncHandler(async (req, res) => {
    if (mongoose.isValidObjectId(req.params.id)) {
      const now = new Date();
      await Promotion.updateOne(
        { _id: req.params.id, status: "paid", startsAt: { $lte: now }, endsAt: { $gt: now } },
        { $inc: { [field]: 1 } },
      );
    }
    res.json({ success: true });
  });

// @desc   Upload the picture for a slide
// @route  POST /api/promotions/upload-image
// @access Private (vendor)
const uploadImage = asyncHandler(async (req, res) => {
  if (!req.file) {
    res.status(400);
    throw new Error("No image file was provided");
  }
  await ownVendor(req, res);
  const result = await uploadBuffer(req.file.buffer, "ember/promotions");
  res.status(201).json({ success: true, data: { url: result.secure_url } });
});

// @desc   Write a slide and get the Paystack reference to pay for it
// @route  POST /api/promotions
// @access Private (vendor)
const create = asyncHandler(async (req, res) => {
  const vendor = await ownVendor(req, res);
  try {
    const promotion = await createPromotion({
      vendor,
      owner: req.user,
      planId: req.body.planId,
      headline: req.body.headline,
      tagline: req.body.tagline,
      image: req.body.image,
      ctaLabel: req.body.ctaLabel,
    });
    res.status(201).json({
      success: true,
      data: {
        id: String(promotion._id),
        reference: promotion.payment.reference,
        amount: promotion.amount,
        amountKobo: Math.round(promotion.amount * 100),
        email: req.user.email,
      },
    });
  } catch (err) {
    if (err instanceof PromotionError) throw withStatus(res, err);
    throw err;
  }
});

// @desc   Confirm payment after Paystack's popup closes. Checks with Paystack itself.
// @route  POST /api/promotions/:id/confirm
// @access Private (vendor)
const confirm = asyncHandler(async (req, res) => {
  const vendor = await ownVendor(req, res);
  const promotion = await ownPromotion(req, res, vendor);
  try {
    const confirmed = await confirmWithPaystack(promotion);
    res.json({ success: true, data: toOwnerView(confirmed) });
  } catch (err) {
    if (err instanceof PromotionError) throw withStatus(res, err);
    throw err;
  }
});

// @desc   A store's own promotions, newest first
// @route  GET /api/promotions/mine
// @access Private (vendor)
const mine = asyncHandler(async (req, res) => {
  const vendor = await ownVendor(req, res);
  const rows = await Promotion.find({ vendor: vendor._id }).sort("-createdAt").limit(50).lean();
  res.json({ success: true, data: rows.map((p) => toOwnerView(p)) });
});

// @desc   Drop a slide that was never paid for
// @route  DELETE /api/promotions/:id
// @access Private (vendor)
const removeDraft = asyncHandler(async (req, res) => {
  const vendor = await ownVendor(req, res);
  const promotion = await ownPromotion(req, res, vendor);
  if (promotion.status !== "awaiting_payment") {
    res.status(409);
    throw new Error("A paid promotion can't be removed. Contact support if something is wrong.");
  }
  await promotion.deleteOne();
  res.json({ success: true, data: {} });
});

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

// @desc   Every promotion, newest first (?status=paid|disabled|awaiting_payment)
// @route  GET /api/admin/promotions
const adminList = asyncHandler(async (req, res) => {
  const filter = {};
  if (["awaiting_payment", "paid", "disabled"].includes(req.query.status)) filter.status = req.query.status;
  const rows = await Promotion.find(filter).sort("-createdAt").limit(200).populate("vendor", "businessName").lean();
  res.json({
    success: true,
    data: rows.map((p) => ({ ...toOwnerView(p), source: p.source, vendorName: p.vendor?.businessName || null })),
  });
});

// @desc   Take a slide off the billboard (moderation) or put it back
// @route  PATCH /api/admin/promotions/:id   body: { disabled: true|false }
const adminSetDisabled = asyncHandler(async (req, res) => {
  const promotion = mongoose.isValidObjectId(req.params.id) ? await Promotion.findById(req.params.id) : null;
  if (!promotion || promotion.status === "awaiting_payment") {
    res.status(404);
    throw new Error("Promotion not found");
  }
  promotion.status = req.body.disabled ? "disabled" : "paid";
  await promotion.save();
  res.json({ success: true, data: toOwnerView(promotion) });
});

// @desc   Put a complimentary slide for a client on the billboard
// @route  POST /api/admin/promotions/featured   body: { headline, tagline?, image?, ctaLabel?, vendorId?, link?, days }
const adminFeature = asyncHandler(async (req, res) => {
  const { headline, tagline, image, ctaLabel, vendorId, link } = req.body;
  const days = Math.min(365, Math.max(1, Math.round(Number(req.body.days) || 7)));
  let vendor = null;
  if (vendorId) {
    vendor = mongoose.isValidObjectId(vendorId) ? await Vendor.findById(vendorId).select("_id") : null;
    if (!vendor) {
      res.status(404);
      throw new Error("Vendor not found");
    }
  }
  const target = vendor ? `/store/${vendor._id}` : String(link || "");
  // Only paths on this site, so a slide can never send people elsewhere.
  if (target && !/^\/(?!\/)/.test(target)) {
    res.status(400);
    throw new Error("The link must be a path on this site, like /store/<id>.");
  }
  const now = new Date();
  const promotion = await Promotion.create({
    vendor: vendor?._id || null,
    owner: req.user._id,
    source: "featured",
    plan: { id: "featured", label: `${days} days (complimentary)`, days },
    amount: 0,
    headline,
    tagline,
    image: image || "",
    ctaLabel: ctaLabel || "Visit store",
    link: target,
    status: "paid",
    startsAt: now,
    endsAt: new Date(now.getTime() + days * 24 * 60 * 60 * 1000),
  });
  res.status(201).json({ success: true, data: toOwnerView(promotion) });
});

module.exports = {
  getPlans,
  getBillboard,
  trackView: countEvent("views"),
  trackClick: countEvent("clicks"),
  uploadImage,
  create,
  confirm,
  mine,
  removeDraft,
  adminList,
  adminSetDisabled,
  adminFeature,
};
