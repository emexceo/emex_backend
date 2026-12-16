const mongoose = require("mongoose");
const Booking = require("../models/Booking");
const Membership = require("../models/Membership");

// A vendor's money from services, for the wallet. Mirrors how orders work:
//   completed  = settled for good (booking finished, no-show fee kept, late-cancel
//                fee kept) and every paid membership. Can be withdrawn.
//   inProgress = paid bookings still waiting to happen. Counts as pending.
// Always the vendor's share, i.e. after the platform's cut.

const toId = (id) => new mongoose.Types.ObjectId(String(id));

async function computeBookingEarnings(vendorId) {
  const v = toId(vendorId);
  const [settled, open, memberships] = await Promise.all([
    Booking.aggregate([
      { $match: { vendor: v, "payment.status": "paid", "settlement.settledAt": { $exists: true } } },
      { $group: { _id: null, total: { $sum: "$settlement.vendorEarning" } } },
    ]),
    Booking.aggregate([
      { $match: { vendor: v, "payment.status": "paid", status: { $in: ["pending", "confirmed"] }, "settlement.settledAt": { $exists: false } } },
      { $group: { _id: null, total: { $sum: "$money.vendorEarning" } } },
    ]),
    Membership.aggregate([
      { $match: { vendor: v, "payment.status": "paid" } },
      { $group: { _id: null, total: { $sum: "$money.vendorEarning" } } },
    ]),
  ]);
  return {
    completed: (settled[0]?.total ?? 0) + (memberships[0]?.total ?? 0),
    inProgress: open[0]?.total ?? 0,
  };
}

const bookingToEarning = (b) => ({
  id: b._id,
  type: "booking_payment",
  amount: b.settlement?.vendorEarning ?? 0,
  description: `Booking ${b.bookingCode} · ${b.serviceName}${b.settlement?.outcome === "no_show" ? " (no-show fee)" : b.settlement?.outcome === "late_cancel" ? " (late cancellation fee)" : ""}`,
  date: b.settlement?.settledAt || b.updatedAt,
});

const membershipToEarning = (m) => ({
  id: m._id,
  type: "booking_payment",
  amount: m.money?.vendorEarning ?? 0,
  description: `Membership · ${m.planName}`,
  date: m.payment?.paidAt || m.updatedAt,
});

/** Most recent service earnings (bookings that paid out something, and memberships). */
async function findRecentServiceEarnings(vendorId, limit = 5) {
  const v = toId(vendorId);
  const [bookings, memberships] = await Promise.all([
    Booking.find({ vendor: v, "payment.status": "paid", "settlement.vendorEarning": { $gt: 0 } })
      .select("bookingCode serviceName settlement updatedAt")
      .sort({ "settlement.settledAt": -1 })
      .limit(limit)
      .lean(),
    Membership.find({ vendor: v, "payment.status": "paid" }).select("planName money payment updatedAt").sort({ "payment.paidAt": -1 }).limit(limit).lean(),
  ]);
  return [...bookings.map(bookingToEarning), ...memberships.map(membershipToEarning)]
    .sort((a, b) => new Date(b.date) - new Date(a.date))
    .slice(0, limit);
}

async function countServiceEarnings(vendorId) {
  const v = toId(vendorId);
  const [b, m] = await Promise.all([
    Booking.countDocuments({ vendor: v, "payment.status": "paid", "settlement.vendorEarning": { $gt: 0 } }),
    Membership.countDocuments({ vendor: v, "payment.status": "paid" }),
  ]);
  return b + m;
}

module.exports = { computeBookingEarnings, findRecentServiceEarnings, countServiceEarnings };
