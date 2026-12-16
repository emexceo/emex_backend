const asyncHandler = require("express-async-handler");
const Booking = require("../models/Booking");
const { BookingError, markRefunded } = require("../services/bookingService");

// @desc   Paid bookings for finance. ?refund=due|refunded  ?status=
// @route  GET /api/admin/bookings
const list = asyncHandler(async (req, res) => {
  const filter = { "payment.status": "paid" };
  if (["due", "refunded"].includes(req.query.refund)) filter["refund.status"] = req.query.refund;
  if (req.query.status) filter.status = String(req.query.status);
  const rows = await Booking.find(filter).sort({ createdAt: -1 }).limit(200).populate("customer", "name phone email").lean();
  res.json({
    success: true,
    data: rows.map((b) => ({
      _id: b._id,
      bookingCode: b.bookingCode,
      vendorName: b.vendorName,
      serviceName: b.serviceName,
      customer: b.customer ? { name: b.customer.name, phone: b.customer.phone, email: b.customer.email } : null,
      status: b.status,
      startsAt: b.startsAt,
      paidTotal: b.money?.total ?? 0,
      platformFee: b.settlement?.settledAt ? b.settlement.platformFee : b.money?.platformFee ?? 0,
      vendorEarning: b.settlement?.settledAt ? b.settlement.vendorEarning : b.money?.vendorEarning ?? 0,
      settled: !!b.settlement?.settledAt,
      refund: b.refund,
      paymentReference: b.payment?.reference,
    })),
  });
});

// @desc   Finance paid the customer back: record the reference
// @route  PATCH /api/admin/bookings/:id/refunded   body: { reference, note? }
const refunded = asyncHandler(async (req, res) => {
  try {
    const b = await markRefunded({ bookingId: req.params.id, reference: req.body?.reference, note: req.body?.note, adminId: req.user._id });
    res.json({ success: true, data: { _id: b._id, refund: b.refund } });
  } catch (err) {
    if (err instanceof BookingError) res.status(err.statusCode);
    throw err;
  }
});

module.exports = { list, markRefunded: refunded };
