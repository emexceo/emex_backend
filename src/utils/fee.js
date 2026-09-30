/**
 * IMPORTANT: These are placeholder formulas. I don't have the contents of
 * your frontend's src/lib/fee.js (only that Checkout.jsx imported
 * calculateDeliveryFee/calculateServiceFee from it), so port the *exact*
 * rules from that file in here rather than trusting these numbers.
 * The frontend version should then just call this endpoint instead of
 * computing fees itself, so there's only one source of truth.
 */

const BASE_DELIVERY_FEE = 500; // NGN, flat component
const PER_KM_RATE = 100; // NGN per km beyond the base
const MIN_DELIVERY_FEE = 500;
const MAX_DELIVERY_FEE = 3000;

const SERVICE_FEE_RATE = 0.10; // 5% of items subtotal
const MIN_SERVICE_FEE = 200;
const MAX_SERVICE_FEE = 1500;

function calculateDeliveryFee({ orderType, distanceKm }) {
  if (orderType !== "delivery" || distanceKm == null) return 0;

  const raw = BASE_DELIVERY_FEE + distanceKm * PER_KM_RATE;
  const clamped = Math.min(Math.max(raw, MIN_DELIVERY_FEE), MAX_DELIVERY_FEE);
  return Math.round(clamped);
}

function calculateServiceFee({ itemsTotal }) {
  const raw = itemsTotal * SERVICE_FEE_RATE;
  const clamped = Math.min(Math.max(raw, MIN_SERVICE_FEE), MAX_SERVICE_FEE);
  return Math.round(clamped);
}

module.exports = { calculateDeliveryFee, calculateServiceFee };