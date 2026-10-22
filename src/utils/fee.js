const cfg = require("../config/business");

// Customer order fees. These mirror the rules in the client's src/lib/fee.js
// (which only shows an estimate); this file is what is actually charged.
const BASE_DELIVERY_FEE = 400; // flat starting fee for any delivery
const PER_KM_RATE = 120; // per km beyond the free radius
const FREE_RADIUS_KM = 1;
const MAX_DELIVERY_FEE = 3000;

const BASE_SERVICE_FEE = 100;
const PER_ITEM_FEE = 20;
const SERVICE_FEE_RATE = 0.01;
const MAX_SERVICE_FEE = 800;

function calculateDeliveryFee({ orderType, distanceKm }) {
  if (orderType === "pickup") return 0;
  if (distanceKm == null) return BASE_DELIVERY_FEE;
  const billableKm = Math.max(0, distanceKm - FREE_RADIUS_KM);
  return Math.min(Math.round(BASE_DELIVERY_FEE + billableKm * PER_KM_RATE), MAX_DELIVERY_FEE);
}

function calculateServiceFee({ itemsTotal, itemCount = 0 }) {
  const fee = BASE_SERVICE_FEE + itemCount * PER_ITEM_FEE + itemsTotal * SERVICE_FEE_RATE;
  return Math.min(Math.round(fee), MAX_SERVICE_FEE);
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

module.exports = { calculateDeliveryFee, calculateServiceFee, calculateWaybillFee, riderEarning };
