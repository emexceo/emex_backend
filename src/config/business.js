// Business rules in one place. Every number here can be overridden from the
// environment, so changing a rate never needs a code change.

const num = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};

module.exports = {
  // --- Referral points -----------------------------------------------------
  // A referrer earns POINTS_PER_REFERRAL when someone registers with their code.
  // 1 point is worth NAIRA_PER_POINT naira. Points can be withdrawn once the
  // balance reaches MIN_POINTS_WITHDRAWAL_NGN, or spent on orders.
  POINTS_PER_REFERRAL: num("POINTS_PER_REFERRAL", 2),
  NAIRA_PER_POINT: num("NAIRA_PER_POINT", 50) || 50,
  MIN_POINTS_WITHDRAWAL_NGN: num("MIN_POINTS_WITHDRAWAL_NGN", 3000),
  // false: the bonus is paid when the new customer verifies their email.
  // true: it is paid when their first order is delivered (stronger against fake accounts).
  REFERRAL_REQUIRES_FIRST_ORDER: process.env.REFERRAL_REQUIRES_FIRST_ORDER === "true",

  // --- Riders --------------------------------------------------------------
  // Share of the delivery fee / waybill fee that goes to the rider.
  RIDER_SHARE: Math.min(1, num("RIDER_SHARE", 0.8)),
  MIN_RIDER_PAYOUT_NGN: num("MIN_RIDER_PAYOUT_NGN", 1000),

  // Rating from average delivery time (minutes). 5.0 at or under FAST, 1.0 at
  // or over SLOW, linear in between. Fewer than RATING_PRIOR_WEIGHT deliveries
  // pull the rating toward RATING_PRIOR so one lucky run can't give 5.0.
  RATING_FAST_MINUTES: num("RATING_FAST_MINUTES", 15),
  RATING_SLOW_MINUTES: num("RATING_SLOW_MINUTES", 60),
  RATING_PRIOR: 4,
  RATING_PRIOR_WEIGHT: 3,
  // Durations outside this range are treated as bad data (forgot to tap a
  // button) and are not counted towards the average.
  MAX_DELIVERY_MINUTES: 180,

  // --- Waybills ------------------------------------------------------------
  WAYBILL_BASE_FEE: num("WAYBILL_BASE_FEE", 500),
  WAYBILL_PER_KM: num("WAYBILL_PER_KM", 120),
  WAYBILL_FREE_KM: num("WAYBILL_FREE_KM", 1),
  WAYBILL_MAX_FEE: num("WAYBILL_MAX_FEE", 8000),
  WAYBILL_SIZE_SURCHARGE: { small: 0, medium: 300, large: 800 },
  // A waybill sent without choosing a rider goes on the open board. If no rider
  // claims it within this many minutes it is cancelled and flagged for refund.
  WAYBILL_CLAIM_WINDOW_MINS: num("WAYBILL_CLAIM_WINDOW_MINS", 60) || 60,

  // --- Billboard (paid promotion slots on the homepage) --------------------
  // Plans a store can buy. Override the whole list with BILLBOARD_PLANS, a JSON
  // array like [{"id":"w1","label":"1 week","days":7,"priceNgn":6000}].
  BILLBOARD_PLANS: (() => {
    const fallback = [
      { id: "d3", label: "3 days", days: 3, priceNgn: 3000 },
      { id: "d7", label: "1 week", days: 7, priceNgn: 6000 },
      { id: "d14", label: "2 weeks", days: 14, priceNgn: 10000 },
      { id: "d30", label: "1 month", days: 30, priceNgn: 18000 },
    ];
    try {
      const parsed = JSON.parse(process.env.BILLBOARD_PLANS || "null");
      const ok =
        Array.isArray(parsed) &&
        parsed.length > 0 &&
        parsed.every((p) => p && p.id && Number(p.days) > 0 && Number(p.priceNgn) > 0);
      return ok
        ? parsed.map((p) => ({ id: String(p.id), label: String(p.label || `${p.days} days`), days: Number(p.days), priceNgn: Number(p.priceNgn) }))
        : fallback;
    } catch {
      return fallback;
    }
  })(),
  // How long each slide stays up before the billboard moves to the next one.
  BILLBOARD_ROTATE_MS: num("BILLBOARD_ROTATE_MS", 6000) || 6000,

  // --- Shared carts ("pay for my order" links) -----------------------------
  SHARED_CART_TTL_HOURS: num("SHARED_CART_TTL_HOURS", 24) || 24,
  SHARED_CART_MAX_OPEN: num("SHARED_CART_MAX_OPEN", 5) || 5,


  // --- Services & bookings --------------------------------------------------
  // The platform keeps this share of every booking and membership payment
  // (0.10 = 10%). It is taken from what the vendor earns; the customer pays the
  // service price plus the payment-processing fee, never a surprise on top.
  BOOKING_COMMISSION_RATE: Math.min(1, num("BOOKING_COMMISSION_RATE", 0.1)),
  // A slot is held for this long while the customer is paying; after that it
  // is released and the unpaid booking expires.
  BOOKING_HOLD_MINS: num("BOOKING_HOLD_MINS", 15) || 15,
  // true (default): bookings are paid online, which is how the platform's cut
  // is collected. false keeps the old pay-at-the-store behaviour (no commission).
  // Read on every access (not once at import) so tests and ops can flip it.
  get BOOKING_PAYMENT_REQUIRED() {
    return process.env.BOOKING_PAYMENT_REQUIRED !== "false";
  },

  // --- Crypto hub ------------------------------------------------------------
  // How long a quoted rate is honoured while the customer sends their payment.
  CRYPTO_RATE_LOCK_MINS: num("CRYPTO_RATE_LOCK_MINS", 20) || 20,
  CRYPTO_MAX_OPEN_ORDERS_PER_USER: num("CRYPTO_MAX_OPEN_ORDERS_PER_USER", 5) || 5,

  // --- Cash on delivery ----------------------------------------------------
  // The checkout only offers Paystack. COD stays off unless explicitly enabled.
  ALLOW_COD: process.env.ALLOW_COD === "true",
};
