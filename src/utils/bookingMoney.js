// Pure money rules for bookings and memberships. No database, no clock, so it
// can be tested on its own. All amounts are whole-naira numbers, rounded here
// so the same figures are stored, charged and shown.
//
//   base           what the vendor is paid for: service price + home/pickup fee,
//                  minus any member discount
//   platformFee    the platform's cut of `base` (10% by default)
//   vendorEarning  base - platformFee
//   processingFee  Paystack's charge, passed on to the customer on top of base
//   total          what the customer actually pays (base + processingFee)
const cfg = require("../config/business");
const { grossUpForPaystack } = require("./fee");

const round = (n) => Math.round(Number(n) || 0);
const clampPct = (n) => Math.min(100, Math.max(0, Number(n) || 0));

/** Platform's share of an amount. */
function commissionOn(amount, rate = cfg.BOOKING_COMMISSION_RATE) {
  return Math.min(round(amount), round(Math.max(0, Number(amount) || 0) * rate));
}

/**
 * The full breakdown for one booking.
 * `discountPercent` is the member discount, applied to the service price only.
 */
function computeBookingMoney({ price, fulfilmentFee = 0, discountPercent = 0, rate = cfg.BOOKING_COMMISSION_RATE }) {
  const servicePrice = Math.max(0, round(price));
  const discount = round((servicePrice * clampPct(discountPercent)) / 100);
  const fee = Math.max(0, round(fulfilmentFee));
  const base = Math.max(0, servicePrice - discount) + fee;
  const platformFee = commissionOn(base, rate);
  const total = base > 0 ? grossUpForPaystack(base) : 0;
  return {
    servicePrice,
    discount,
    fulfilmentFee: fee,
    base,
    platformFee,
    vendorEarning: base - platformFee,
    processingFee: total - base,
    total,
  };
}

/**
 * What happens to the money when a booking ends.
 *   outcome "completed"  -> the vendor keeps everything (minus the platform's cut)
 *   outcome "no_show" / "late_cancel" -> the vendor keeps `retainPercent` of base,
 *                           the rest is due back to the customer
 *   outcome "refund"     -> nothing is kept; base is due back (vendor declined,
 *                           cancelled in time, or the store cancelled)
 * A full refund hands back everything the customer paid, including the
 * processing fee (the platform absorbs it: the customer did nothing wrong).
 * A partial outcome refunds only the part of `base` the vendor doesn't keep.
 */
function settle({ base, processingFee = 0, outcome, retainPercent = 0, rate = cfg.BOOKING_COMMISSION_RATE }) {
  const b = Math.max(0, round(base));
  let retained;
  if (outcome === "completed") retained = b;
  else if (outcome === "no_show" || outcome === "late_cancel") retained = round((b * clampPct(retainPercent)) / 100);
  else retained = 0;
  const platformFee = commissionOn(retained, rate);
  const refundDue = outcome === "refund" ? b + Math.max(0, round(processingFee)) : b - retained;
  return { retained, platformFee, vendorEarning: retained - platformFee, refundDue };
}

module.exports = { computeBookingMoney, settle, commissionOn };
