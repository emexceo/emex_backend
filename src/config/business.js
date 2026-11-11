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

  // --- Cash on delivery ----------------------------------------------------
  // The checkout only offers Paystack. COD stays off unless explicitly enabled.
  ALLOW_COD: process.env.ALLOW_COD === "true",
};
