const crypto = require("crypto");
const Promotion = require("../models/Promotion");
const Transaction = require("../models/Transaction");
const { verifyTransaction } = require("./paystackService");
const cfg = require("../config/business");

class PromotionError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
const clean = (v, max) => String(v ?? "").trim().slice(0, max);

/** Paystack reference for a promotion payment (letters, digits and dashes only). */
const generatePromotionReference = () => `EMXPR-${crypto.randomBytes(12).toString("hex")}`;

const findPlan = (id) => cfg.BILLBOARD_PLANS.find((p) => p.id === id) || null;

/**
 * Step 1: the store picks a plan and writes its slide. The price comes from
 * the server's plan list, never from the client. The slide is saved as
 * `awaiting_payment` with the Paystack reference the store must pay with.
 */
async function createPromotion({ vendor, owner, planId, headline, tagline, image, ctaLabel }) {
  const plan = findPlan(planId);
  if (!plan) throw new PromotionError("Pick one of the promotion plans.");
  if (!vendor.isApproved) {
    throw new PromotionError("Your store needs to be verified before you can promote it.", 403);
  }
  const title = clean(headline, 60);
  if (!title) throw new PromotionError("Write a headline for your slide.");

  return Promotion.create({
    vendor: vendor._id,
    owner: owner._id,
    source: "paid",
    plan: { id: plan.id, label: plan.label, days: plan.days },
    amount: plan.priceNgn,
    headline: title,
    tagline: clean(tagline, 140),
    // No image given: the slide falls back to the store's own banner or logo.
    image: clean(image, 500) || vendor.bannerImage || vendor.profileImage || "",
    ctaLabel: clean(ctaLabel, 24) || "Visit store",
    link: `/store/${vendor._id}`,
    payment: { reference: generatePromotionReference(), status: "pending" },
    status: "awaiting_payment",
  });
}

/**
 * Step 2: payment is confirmed, by the store's confirm call or by the webhook,
 * whichever lands first (both are safe to run more than once). `paid` is what
 * Paystack says was charged. A store that buys again while a slide is still
 * running is queued: the new slide starts when the last one ends.
 */
async function confirmPayment(promotion, paid) {
  if (promotion.status !== "awaiting_payment") return promotion; // already confirmed (or disabled)

  if (paid.status !== "success") throw new PromotionError("Payment was not successful.", 402);
  if (paid.currency !== "NGN" || paid.amountKobo !== Math.round(promotion.amount * 100)) {
    console.error(
      `Promotion ${promotion._id}: paid ${paid.amountKobo} ${paid.currency}, expected ${Math.round(promotion.amount * 100)} kobo`,
    );
    throw new PromotionError("The amount paid does not match the plan price. Please contact support.", 400);
  }

  const now = new Date();
  const queued = await Promotion.findOne({
    vendor: promotion.vendor,
    status: "paid",
    endsAt: { $gt: now },
  })
    .sort({ endsAt: -1 })
    .select("endsAt")
    .lean();
  const startsAt = queued ? queued.endsAt : now;
  const endsAt = new Date(startsAt.getTime() + promotion.plan.days * DAY_MS);

  const confirmed = await Promotion.findOneAndUpdate(
    { _id: promotion._id, status: "awaiting_payment" },
    { $set: { status: "paid", startsAt, endsAt, "payment.status": "paid", "payment.paidAt": now } },
    { new: true },
  );
  if (!confirmed) return Promotion.findById(promotion._id); // someone else confirmed it a moment ago

  try {
    await Transaction.findOneAndUpdate(
      { reference: confirmed.payment.reference },
      {
        $set: {
          user: confirmed.owner,
          vendor: confirmed.vendor,
          description: `Billboard promotion: ${confirmed.plan.label}`,
          metadata: { promotion: String(confirmed._id), plan: confirmed.plan.id },
        },
        $setOnInsert: {
          reference: confirmed.payment.reference,
          type: "promotion_payment",
          amount: confirmed.amount,
          currency: "NGN",
          method: "paystack",
          status: "success",
          confirmedAt: now,
        },
      },
      { upsert: true },
    );
  } catch (err) {
    console.error(`Could not record transaction for promotion ${confirmed._id}:`, err.message);
  }
  return confirmed;
}

/** The store's confirm call: ask Paystack directly, never trust the browser. */
async function confirmWithPaystack(promotion) {
  if (promotion.status !== "awaiting_payment") return promotion;

  let verified;
  try {
    verified = await verifyTransaction(promotion.payment.reference);
  } catch (err) {
    console.error("Paystack verification failed:", err.message);
    throw new PromotionError("Could not verify the payment yet. Please try again in a moment.", 502);
  }
  if (["ongoing", "pending", "processing"].includes(verified.status)) {
    throw new PromotionError("Your payment is still being processed. Please wait a moment.", 409);
  }
  return confirmPayment(promotion, verified);
}

/**
 * Every slide that is live right now, in the order the billboard shows them.
 * The order is decided here so every visitor sees the same rotation: oldest
 * running slide first, with featured slides interleaved by start time.
 */
async function listLive(now = new Date()) {
  return Promotion.find({ status: "paid", startsAt: { $lte: now }, endsAt: { $gt: now } })
    .sort({ startsAt: 1, _id: 1 })
    .limit(20)
    .lean();
}

const toSlide = (p) => ({
  id: String(p._id),
  headline: p.headline,
  tagline: p.tagline,
  image: p.image,
  ctaLabel: p.ctaLabel,
  link: p.link,
  sponsored: p.source === "paid",
});

/** What a store sees about its own promotions. */
const toOwnerView = (p, now = new Date()) => ({
  id: String(p._id),
  headline: p.headline,
  tagline: p.tagline,
  image: p.image,
  plan: p.plan,
  amount: p.amount,
  phase: typeof p.phase === "function" ? p.phase(now) : new Promotion(p).phase(now),
  startsAt: p.startsAt,
  endsAt: p.endsAt,
  views: p.views,
  clicks: p.clicks,
  createdAt: p.createdAt,
});

module.exports = {
  PromotionError,
  findPlan,
  createPromotion,
  confirmPayment,
  confirmWithPaystack,
  listLive,
  toSlide,
  toOwnerView,
};
