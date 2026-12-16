const mongoose = require("mongoose");
const Membership = require("../models/Membership");
const Vendor = require("../models/Vendor");
const Transaction = require("../models/Transaction");
const cfg = require("../config/business");
const { computeBookingMoney } = require("../utils/bookingMoney");
const { generateMembershipReference } = require("../utils/codes");
const { verifyTransaction } = require("./paystackService");
const { loadRules, BookingError } = require("./bookingService");
const { emitTo } = require("./orderEvents");

const DAY = 86400000;
const REUSE_WINDOW_MS = 30 * 60000; // an unpaid attempt for the same plan is reused, not duplicated

/**
 * Starts buying a plan. A paid plan returns an `awaiting_payment` membership
 * and the payment details; a free plan is active at once. Plan terms are
 * copied onto the membership so later edits don't change what was bought.
 */
async function createMembership({ customer, vendorId, planId }) {
  if (!mongoose.isValidObjectId(vendorId)) throw new BookingError("Store not found.", 404);
  const vendor = await Vendor.findById(vendorId);
  if (!vendor || vendor.offering === "products") throw new BookingError("Store not found.", 404);

  const rules = await loadRules(vendor);
  if (!rules.membership || rules.membership.mode === "off") throw new BookingError("This store doesn't offer memberships.", 409);
  const plan = rules.membership.plans.find((p) => p.id === planId && p.isActive);
  if (!plan) throw new BookingError("That plan isn't available.", 404);

  const now = new Date();
  const current = await Membership.findOne({ customer: customer._id, vendor: vendor._id, status: "active", endsAt: { $gt: now } }).lean();
  if (current) {
    throw new BookingError(`You're already a member until ${current.endsAt.toISOString().slice(0, 10)}. You can renew once it ends.`, 409);
  }

  const m = computeBookingMoney({ price: plan.priceNgn });
  const money = cfg.BOOKING_PAYMENT_REQUIRED ? m : { ...m, platformFee: 0, vendorEarning: 0, processingFee: 0, total: 0 };
  const free = money.total === 0;

  // Same unpaid plan started in the last half hour: pick up where they left off.
  if (!free) {
    const open = await Membership.findOne({
      customer: customer._id,
      vendor: vendor._id,
      planId: plan.id,
      status: "awaiting_payment",
      "payment.status": "pending",
      createdAt: { $gt: new Date(now.getTime() - REUSE_WINDOW_MS) },
    });
    if (open) return { membership: open, payment: paymentInit(open, customer) };
  }

  const membership = await Membership.create({
    customer: customer._id,
    vendor: vendor._id,
    vendorName: vendor.businessName,
    planId: plan.id,
    planName: plan.name,
    priceNgn: plan.priceNgn,
    durationDays: plan.durationDays,
    bookingDiscountPercent: plan.bookingDiscountPercent,
    maxBookingsPerWeek: plan.maxBookingsPerWeek,
    money,
    ...(free
      ? { status: "active", startsAt: now, endsAt: new Date(now.getTime() + plan.durationDays * DAY), payment: { status: "none" } }
      : { status: "awaiting_payment", payment: { reference: generateMembershipReference(), status: "pending" } }),
  });
  if (free) emitTo(`vendor:${vendor._id}`, "membership:new", toVendorView(membership));
  return { membership, payment: free ? null : paymentInit(membership, customer) };
}

function paymentInit(membership, customer) {
  if (membership.status !== "awaiting_payment" || membership.payment?.status !== "pending") return null;
  return { reference: membership.payment.reference, amountKobo: Math.round(membership.money.total * 100), email: customer?.email };
}

/** Payment confirmed (client confirm call or webhook): activate the membership. Safe to repeat. */
async function confirmMembershipPayment(membership, paid) {
  if (membership.payment?.status !== "pending") return membership;
  if (paid.status !== "success") throw new BookingError("Payment was not successful.", 402);
  if (paid.currency !== "NGN" || paid.amountKobo !== Math.round(membership.money.total * 100)) {
    console.error(`Membership ${membership._id}: paid ${paid.amountKobo} ${paid.currency}, expected ${Math.round(membership.money.total * 100)} kobo`);
    throw new BookingError("The amount paid does not match the plan price. Please contact support.", 400);
  }

  const now = new Date();
  const active = await Membership.findOneAndUpdate(
    { _id: membership._id, "payment.status": "pending" },
    {
      $set: {
        status: "active",
        startsAt: now,
        endsAt: new Date(now.getTime() + membership.durationDays * DAY),
        "payment.status": "paid",
        "payment.paidAt": now,
      },
    },
    { new: true },
  );
  if (!active) return Membership.findById(membership._id);

  try {
    await Transaction.findOneAndUpdate(
      { reference: active.payment.reference },
      {
        $set: {
          user: active.customer,
          vendor: active.vendor,
          vendorName: active.vendorName,
          description: `Membership · ${active.planName} · ${active.vendorName}`,
          metadata: { membershipId: String(active._id), base: active.money.base, platformFee: active.money.platformFee, vendorEarning: active.money.vendorEarning },
        },
        $setOnInsert: { reference: active.payment.reference, type: "membership_payment", amount: active.money.total, currency: "NGN", method: "paystack", status: "success", confirmedAt: now },
      },
      { upsert: true },
    );
  } catch (err) {
    console.error(`Could not record transaction for membership ${active._id}:`, err.message);
  }
  emitTo(`vendor:${active.vendor}`, "membership:new", toVendorView(active));
  return active;
}

async function confirmMembershipWithPaystack(membership) {
  if (membership.payment?.status !== "pending") return membership;
  let verified;
  try {
    verified = await verifyTransaction(membership.payment.reference);
  } catch (err) {
    console.error("Paystack verification failed:", err.message);
    throw new BookingError("Could not verify the payment yet. Please try again in a moment.", 502);
  }
  if (["ongoing", "pending", "processing"].includes(verified.status)) {
    throw new BookingError("Your payment is still being processed. Please wait a moment.", 409);
  }
  return confirmMembershipPayment(membership, verified);
}

// A membership whose term ended reads as expired without needing a sweep.
const effectiveStatus = (m) => (m.status === "active" && m.endsAt && new Date(m.endsAt) <= new Date() ? "expired" : m.status);

const toCustomerView = (m) => ({
  _id: m._id,
  vendor: m.vendor,
  vendorName: m.vendorName,
  planId: m.planId,
  planName: m.planName,
  priceNgn: m.priceNgn,
  durationDays: m.durationDays,
  bookingDiscountPercent: m.bookingDiscountPercent,
  maxBookingsPerWeek: m.maxBookingsPerWeek,
  status: effectiveStatus(m),
  startsAt: m.startsAt,
  endsAt: m.endsAt,
  total: m.money?.total,
  createdAt: m.createdAt,
});

const toVendorView = (m) => ({
  ...toCustomerView(m),
  customer: m.customer,
  earnings: { base: m.money?.base, platformFee: m.money?.platformFee, vendorEarning: m.money?.vendorEarning },
});

module.exports = {
  createMembership,
  confirmMembershipPayment,
  confirmMembershipWithPaystack,
  paymentInit,
  effectiveStatus,
  toCustomerView,
  toVendorView,
};
