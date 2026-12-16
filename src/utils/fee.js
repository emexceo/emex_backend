const cfg = require("../config/business");

// Customer order fees. These mirror the rules in the client's src/lib/fee.js
// (which only shows an estimate); this file is what is actually charged.
const BASE_DELIVERY_FEE = 400; // flat starting fee for any delivery
const PER_KM_RATE = 120; // per km beyond the free radius
const FREE_RADIUS_KM = 1;
const MAX_DELIVERY_FEE = 3000;

// Platform's own service fee (what we keep).
const BASE_SERVICE_FEE = 250;
const PER_ITEM_FEE = 35;
const SERVICE_FEE_RATE = 0.03;
const MAX_SERVICE_FEE = 2000;

// Paystack's charge on the amount the customer pays: 1.5% + a flat N100,
// where the N100 only applies from N2,500 up, and the whole fee is capped.
// We pass it on to the customer so the platform and vendors are not out of
// pocket. Paystack charges on the FULL amount paid (items + delivery + our
// fees + its own fee), so it has to be grossed up, not just added on.
const PAYSTACK_RATE = 0.015;
const PAYSTACK_FLAT_FEE = 100;
const PAYSTACK_FLAT_THRESHOLD = 2500;
const PAYSTACK_FEE_CAP = 2000;

function calculateDeliveryFee({ orderType, distanceKm }) {
  if (orderType === "pickup") return 0;
  if (distanceKm == null) return BASE_DELIVERY_FEE;
  const billableKm = Math.max(0, distanceKm - FREE_RADIUS_KM);
  return Math.min(Math.round(BASE_DELIVERY_FEE + billableKm * PER_KM_RATE), MAX_DELIVERY_FEE);
}

// Paystack's fee for a given charged amount (used to check our maths).
function paystackFeeOn(amount) {
  if (amount <= 0) return 0;
  const flat = amount >= PAYSTACK_FLAT_THRESHOLD ? PAYSTACK_FLAT_FEE : 0;
  return Math.min(amount * PAYSTACK_RATE + flat, PAYSTACK_FEE_CAP);
}

// The amount to charge so that, after Paystack takes its cut, we are left
// with exactly `net`. Rounded up to the naira so we never come out short.
function grossUpForPaystack(net) {
  if (net <= 0) return 0;

  // Small payment: 1.5% only, no flat fee.
  const small = Math.ceil(net / (1 - PAYSTACK_RATE));
  if (small < PAYSTACK_FLAT_THRESHOLD) return small;

  // From N2,500: 1.5% + N100, never more than the cap.
  const withFlat = (net + PAYSTACK_FLAT_FEE) / (1 - PAYSTACK_RATE);
  return Math.ceil(Math.min(withFlat, net + PAYSTACK_FEE_CAP));
}

// Full breakdown of what the customer is charged on top of the items and
// delivery. `deliveryFee` must be passed in so Paystack's fee is worked out on
// the real total, not just the items.
function calculateOrderCharges({ itemsTotal, itemCount = 0, deliveryFee = 0 }) {
  const platformFee = Math.min(
    Math.round(BASE_SERVICE_FEE + itemCount * PER_ITEM_FEE + itemsTotal * SERVICE_FEE_RATE),
    MAX_SERVICE_FEE,
  );
  const net = itemsTotal + deliveryFee + platformFee;
  const total = grossUpForPaystack(net);
  const paystackFee = total - net;
  return {
    platformFee, // our service fee
    paystackFee, // payment processing, passed through
    serviceFee: platformFee + paystackFee, // the single "service fee" line shown to the customer
    total, // the amount to send to Paystack
  };
}

// Kept as a number so existing callers don't break. Pass `deliveryFee` for an
// accurate Paystack component.
function calculateServiceFee(args) {
  return calculateOrderCharges(args).serviceFee;
}

// Fee a client pays to send a waybill through a rider.
function calculateWaybillFee({ distanceKm, size = "small" }) {
  const km = Number.isFinite(distanceKm) ? Math.max(0, distanceKm) : 0;
  const billableKm = Math.max(0, km - cfg.WAYBILL_FREE_KM);
  const surcharge = cfg.WAYBILL_SIZE_SURCHARGE[size] ?? 0;
  const fee = cfg.WAYBILL_BASE_FEE + billableKm * cfg.WAYBILL_PER_KM + surcharge;
  return Math.min(Math.round(fee), cfg.WAYBILL_MAX_FEE);
}

// What the rider keeps from a fee (the rest is the platform's).
function riderEarning(fee) {
  return Math.round(Math.max(0, fee) * cfg.RIDER_SHARE * 100) / 100;
}

module.exports = {
  calculateDeliveryFee,
  calculateServiceFee,
  calculateOrderCharges,
  calculateWaybillFee,
  riderEarning,
  paystackFeeOn,
  grossUpForPaystack,
};