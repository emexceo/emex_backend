const asyncHandler = require('express-async-handler');
const Vendor = require('../models/Vendor');
const Rider = require('../models/Rider');
const Order = require('../models/Order');
const Withdrawal = require('../models/Withdrawal');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const Payout = require('../models/Payout');
const Waybill = require('../models/Waybill');
const { settlePayout } = require('../services/payouts');
const { broadcastOrder, emitTo } = require('../services/orderEvents');

// Adjust if your User model marks customers differently (e.g. no role field).
const CUSTOMER = { role: 'customer' };

const OPEN_ORDER = { $nin: ['delivered', 'cancelled'] };
const WITHDRAWAL_STATUSES = ['pending', 'processing', 'queued', 'completed', 'failed'];
const WITHDRAWAL_FINAL = ['completed', 'failed'];
// Per the Withdrawal schema, inFlight is true only while pending/processing.
const IN_FLIGHT = ['pending', 'processing'];

const send = (res, data) => res.json({ success: true, data });
const fail = (res, code, message) => {
  res.status(code);
  throw new Error(message);
};
const personName = (u) => u?.name || u?.fullName;

// GET /api/admin/stats
exports.getStats = asyncHandler(async (req, res) => {
  const [pendingVendors, unassignedOrders, riders, withdrawalsInProgress, transactions, customers] =
    await Promise.all([
      Vendor.countDocuments({ isApproved: false }),
      // delivery === false means customer pickup, which never needs a rider
      Order.countDocuments({ rider: null, status: OPEN_ORDER, delivery: { $ne: false } }),
      Rider.countDocuments(),
      Withdrawal.countDocuments({ status: { $in: ['pending', 'processing', 'queued'] } }),
      Transaction.countDocuments(),
      User.countDocuments(CUSTOMER),
    ]);
  send(res, {
    pendingVendors,
    unassignedOrders,
    riders,
    withdrawalsInProgress,
    transactions,
    customers,
  });
});

// GET /api/admin/vendors
exports.getVendors = asyncHandler(async (req, res) => {
  const vendors = await Vendor.find().populate('owner', 'name fullName').sort('-createdAt');
  send(res, vendors.map((v) => ({
    _id: v._id,
    businessName: v.businessName,
    type: v.type,
    ownerName: personName(v.owner),
    status: v.isApproved ? 'approved' : 'pending',
  })));
});

// PATCH /api/admin/vendors/:id/approve
exports.approveVendor = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findByIdAndUpdate(
    req.params.id,
    { isApproved: true },
    { new: true },
  );
  if (!vendor) fail(res, 404, 'Vendor not found');
  send(res, { _id: vendor._id, status: vendor.isApproved ? 'approved' : 'pending' });
});

// GET /api/admin/orders
exports.getOrders = asyncHandler(async (req, res) => {
  const orders = await Order.find()
    .populate('customer', 'name fullName')
    .populate('vendor', 'businessName')
    .populate({ path: 'rider', populate: { path: 'user', select: 'name fullName' } })
    .sort('-createdAt')
    .limit(200);
  send(res, orders.map((o) => ({
    _id: o._id,
    orderNumber: o.orderNumber || String(o._id).slice(-6).toUpperCase(),
    customerName: personName(o.customer),
    vendorName: o.vendor?.businessName || o.vendorName,
    total: o.pricing?.total,
    status: o.status,
    delivery: o.delivery,
    rider: o.rider ? { _id: o.rider._id, name: personName(o.rider.user) } : null,
  })));
});

// PATCH /api/admin/orders/:id/rider   body: { riderId }  (empty/null = unassign)
exports.assignRider = asyncHandler(async (req, res) => {
  const { riderId } = req.body;
  const order = await Order.findById(req.params.id);
  if (!order) fail(res, 404, 'Order not found');
  if (['delivered', 'cancelled'].includes(order.status)) {
    fail(res, 400, `The rider can't be changed on a ${order.status} order`);
  }

  const prevId = order.rider ? String(order.rider) : null;
  const nextId = riderId ? String(riderId) : null;

  if (prevId !== nextId) {
    if (nextId) {
      const rider = await Rider.findById(nextId);
      if (!rider) fail(res, 404, 'Rider not found');
      if (!rider.isApproved) fail(res, 400, 'This rider has not been approved yet');
      if (!rider.hasCapacity()) fail(res, 409, 'This rider is already carrying their maximum number of orders');
      await Rider.updateOne({ _id: nextId }, { $addToSet: { currentOrders: order._id } });
    }
    // Free the previous rider's slot so the cron / capacity checks stay correct
    if (prevId) await Rider.updateOne({ _id: prevId }, { $pull: { currentOrders: order._id } });

    order.rider = nextId;
    if (nextId && order.status === 'ready_for_pickup') {
      order.pushStatus('rider_assigned', 'Rider assigned by admin');
    } else if (!nextId && order.status === 'rider_assigned') {
      order.pushStatus('ready_for_pickup', 'Rider unassigned by admin');
    }
    await order.save();
    await broadcastOrder(order);
    // Tell the riders' pages to refresh their queues (the rider's page just refetches).
    for (const id of [nextId, prevId]) {
      if (id) emitTo(`rider:${id}`, 'order:assigned', { orderId: order._id });
    }
  }

  send(res, { _id: order._id, rider: order.rider, status: order.status });
});

// GET /api/admin/riders
exports.getRiders = asyncHandler(async (req, res) => {
  const [riders, counts] = await Promise.all([
    Rider.find().populate('user', 'name fullName phone'),
    Order.aggregate([
      { $match: { rider: { $ne: null }, status: OPEN_ORDER } },
      { $group: { _id: '$rider', n: { $sum: 1 } } },
    ]),
  ]);
  const active = new Map(counts.map((c) => [String(c._id), c.n]));
  send(res, riders.map((r) => ({
    _id: r._id,
    name: personName(r.user),
    phone: r.user?.phone,
    vehicleType: r.vehicleType,
    status: r.isApproved ? 'approved' : 'pending',
    activeOrders: active.get(String(r._id)) || 0,
    rating: r.rating,
    deliveries: r.numDeliveries,
    avgDeliveryMinutes: r.avgDeliveryMinutes,
    revenue: r.revenue,
    balance: r.balance,
  })));
});

// PATCH /api/admin/riders/:id/approve
exports.approveRider = asyncHandler(async (req, res) => {
  const rider = await Rider.findByIdAndUpdate(
    req.params.id,
    { isApproved: true },
    { new: true },
  );
  if (!rider) fail(res, 404, 'Rider not found');
  send(res, { _id: rider._id, status: rider.isApproved ? 'approved' : 'pending' });
});

// GET /api/admin/withdrawals
// Vendor withdrawals plus rider payouts and referral withdrawals, in one list.
// Full bank details: this list is only served to superadmin/finance, who need
// the whole account number and name to make the transfer.
const bankDetails = (b) => ({
  bankName: b?.bankName || '',
  accountNumber: b?.accountNumber || '',
  accountName: b?.accountName || '',
});

exports.getWithdrawals = asyncHandler(async (req, res) => {
  const [vendorList, payouts] = await Promise.all([
    Withdrawal.find().populate('vendor', 'businessName').sort('-createdAt').limit(200).lean(),
    Payout.find()
      .populate({ path: 'rider', populate: { path: 'user', select: 'name fullName' } })
      .populate('user', 'name fullName')
      .sort('-createdAt')
      .limit(200)
      .lean(),
  ]);

  const rows = [
    ...vendorList.map((w) => ({
      _id: w._id,
      reference: w.reference,
      vendorName: w.vendor?.businessName,
      kind: 'vendor',
      amount: w.amount,
      bank: bankDetails(w.bank),
      status: w.status,
      paymentReference: w.paymentReference || '',
      createdAt: w.createdAt,
    })),
    ...payouts.map((p) => ({
      _id: p._id,
      reference: p.reference,
      // The dashboard column is "vendorName"; riders and customers show up there with a label.
      vendorName: `${personName(p.kind === 'rider' ? p.rider?.user : p.user) || 'Unknown'} (${p.kind === 'rider' ? 'rider' : 'referral'})`,
      kind: p.kind,
      amount: p.amount,
      bank: bankDetails(p.bank),
      status: p.status,
      paymentReference: p.paymentReference || '',
      createdAt: p.createdAt,
    })),
  ].sort((x, y) => new Date(y.createdAt) - new Date(x.createdAt));

  send(res, rows.slice(0, 300));
});

// PATCH /api/admin/withdrawals/:id   body: { status, paymentReference }
// Completed and failed withdrawals are final: completed means money has left,
// failed means it has already gone back to the vendor's wallet (or the
// rider's balance / the customer's points).
exports.updateWithdrawal = asyncHandler(async (req, res) => {
  const { status, paymentReference = '' } = req.body;
  const ref = String(paymentReference).trim();

  if (!WITHDRAWAL_STATUSES.includes(status)) fail(res, 400, 'Invalid status');
  if (status === 'completed' && !ref) {
    fail(res, 400, 'A payment reference is required to mark a withdrawal as completed');
  }

  // Rider payouts and referral withdrawals live in the Payout collection.
  const payout = await Payout.findById(req.params.id);
  if (payout) {
    if (['completed', 'failed'].includes(payout.status)) {
      fail(res, 409, 'This withdrawal is already completed or failed and can no longer be changed');
    }
    if (['completed', 'failed'].includes(status)) {
      const done = await settlePayout(payout, status, {
        reason: status === 'failed' ? 'Marked as failed by admin' : undefined,
        paymentReference: ref || undefined,
        processedBy: req.user._id,
        manual: true,
      });
      if (!done) fail(res, 409, 'This withdrawal is already completed or failed and can no longer be changed');
      return send(res, { _id: done._id, status: done.status, paymentReference: done.paymentReference });
    }
    payout.status = status;
    payout.open = true;
    payout.processedBy = req.user._id;
    if (ref) payout.paymentReference = ref;
    await payout.save();
    return send(res, { _id: payout._id, status: payout.status, paymentReference: payout.paymentReference });
  }

  const set = { status, inFlight: IN_FLIGHT.includes(status), processedBy: req.user._id };
  if (ref) set.paymentReference = ref;
  if (status === 'completed') {
    set.completedAt = new Date();
    set.paidManually = true;
  }
  if (status === 'failed') set.failureReason = 'Marked as failed by admin';

  let w;
  try {
    w = await Withdrawal.findOneAndUpdate(
      { _id: req.params.id, status: { $nin: WITHDRAWAL_FINAL } },
      { $set: set },
      { new: true },
    );
  } catch (err) {
    // The partial unique index allows only one in-flight withdrawal per vendor
    if (err.code === 11000) fail(res, 409, 'This vendor already has another withdrawal in progress');
    throw err;
  }

  if (!w) {
    const exists = await Withdrawal.exists({ _id: req.params.id });
    if (!exists) fail(res, 404, 'Withdrawal not found');
    fail(res, 409, 'This withdrawal is already completed or failed and can no longer be changed');
  }
  send(res, { _id: w._id, status: w.status, paymentReference: w.paymentReference });
});

// GET /api/admin/waybills
exports.getWaybills = asyncHandler(async (req, res) => {
  const list = await Waybill.find({ status: { $ne: 'awaiting_payment' } })
    .populate({ path: 'rider', populate: { path: 'user', select: 'name fullName' } })
    .sort('-createdAt')
    .limit(200)
    .lean();
  send(res, list.map((w) => ({
    _id: w._id,
    waybillId: w.waybillId,
    senderName: w.sender?.name,
    riderName: personName(w.rider?.user),
    fee: w.fee,
    status: w.status,
    refundDue: !!w.refundDue && !w.refunded,
    paymentReference: w.payment?.reference,
    createdAt: w.createdAt,
  })));
});

// PATCH /api/admin/waybills/:id/refunded   (finance marks a cancelled waybill as refunded via Paystack)
exports.markWaybillRefunded = asyncHandler(async (req, res) => {
  const w = await Waybill.findOneAndUpdate(
    { _id: req.params.id, refundDue: true, refunded: false },
    { $set: { refunded: true } },
    { new: true },
  );
  if (!w) fail(res, 404, 'No waybill is waiting for a refund with that id');
  send(res, { _id: w._id, refunded: true });
});

// GET /api/admin/transactions
exports.getTransactions = asyncHandler(async (req, res) => {
  const list = await Transaction.find().sort('-createdAt').limit(200).lean();
  send(res, list.map((t) => ({
    _id: t._id,
    type: t.type,
    party: t.vendorName || t.description,
    amount: t.amount,
    createdAt: t.createdAt,
    reference: t.reference,
  })));
});
