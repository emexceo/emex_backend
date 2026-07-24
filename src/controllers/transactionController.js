const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');

// @desc   Create a transaction (order payment, payout, or refund)
// @route  POST /api/transactions
// @access Private (customer creates order_payment; admin creates payouts/refunds)
const createTransaction = asyncHandler(async (req, res) => {
  const { type, order, amount, method, metadata, userId } = req.body;

  const validTypes = ['order_payment', 'vendor_payout', 'rider_payout', 'refund'];
  if (!validTypes.includes(type)) {
    res.status(400);
    throw new Error(`type must be one of: ${validTypes.join(', ')}`);
  }

  if (!amount || amount <= 0) {
    res.status(400);
    throw new Error('A valid positive amount is required');
  }

  // Only admins can create transactions on behalf of someone else
  // (payouts, refunds). Customers can only create their own order_payment.
  let targetUserId = req.user._id;
  if (userId && userId !== String(req.user._id)) {
    if (req.user.role !== 'admin') {
      res.status(403);
      throw new Error('Not authorized to create a transaction for another user');
    }
    targetUserId = userId;
  }

  if (type !== 'order_payment' && req.user.role !== 'admin') {
    res.status(403);
    throw new Error('Only admins can create payout or refund transactions');
  }

  // If linked to an order, verify it exists and (for order_payment) that the
  // requesting user actually owns it, so a customer can't pay for someone else's order.
  let orderDoc = null;
  if (order) {
    if (!mongoose.Types.ObjectId.isValid(order)) {
      res.status(400);
      throw new Error('Invalid order id');
    }
    orderDoc = await Order.findById(order);
    if (!orderDoc) {
      res.status(404);
      throw new Error('Order not found');
    }
    if (
      type === 'order_payment' &&
      req.user.role !== 'admin' &&
      String(orderDoc.customer) !== String(req.user._id)
    ) {
      res.status(403);
      throw new Error('Not authorized to create a payment for this order');
    }
  }

  const transaction = await Transaction.create({
    user: targetUserId,
    type,
    order: orderDoc?._id || null,
    amount,
    method: method || 'bank_transfer',
    metadata: metadata || {},
    status: 'pending',
  });

  res.status(201).json({ success: true, data: transaction });
});

// @desc   Get a single transaction by id
// @route  GET /api/transactions/:id
// @access Private (owner or admin)
const getTransactionById = asyncHandler(async (req, res) => {
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400);
    throw new Error('Invalid transaction id');
  }

  const transaction = await Transaction.findById(id)
    .populate('user', 'name email role')
    .populate('order', 'total status orderType');

  if (!transaction) {
    res.status(404);
    throw new Error('Transaction not found');
  }

  if (req.user.role !== 'admin' && String(transaction.user._id) !== String(req.user._id)) {
    res.status(403);
    throw new Error('Not authorized to view this transaction');
  }

  res.json({ success: true, data: transaction });
});

// @desc   Get the logged-in user's own transactions (customer/vendor/rider wallet history)
// @route  GET /api/transactions/me
// @access Private
const getMyTransactions = asyncHandler(async (req, res) => {
  const { type, status, page = 1, limit = 20 } = req.query;

  const filter = { user: req.user._id };
  if (type) filter.type = type;
  if (status) filter.status = status;

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));

  const [transactions, total] = await Promise.all([
    Transaction.find(filter)
      .sort({ createdAt: -1 })
      .skip((pageNum - 1) * limitNum)
      .limit(limitNum)
      .populate('order', 'total status orderType'),
    Transaction.countDocuments(filter),
  ]);

  res.json({
    success: true,
    data: transactions,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      pages: Math.ceil(total / limitNum),
    },
  });
});

// @desc   Get all transactions across all users (admin finance view)
// @route  GET /api/transactions
// @access Private/Admin
const getAllTransactions = asyncHandler(async (req, res) => {
  const { type, status, userId, from, to, page = 1, limit = 20 } = req.query;

  const filter = {};
  if (type) filter.type = type;
  if (status) filter.status = status;
  if (userId) {
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      res.status(400);
      throw new Error('Invalid userId');
    }
    filter.user = userId;
  }
  if (from || to) {
    filter.createdAt = {};
    if (from) filter.createdAt.$gte = new Date(from);
    if (to) filter.createdAt.$lte = new Date(to);
  }

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));

  const [transactions, total] = await Promise.all([
    Transaction.find(filter)
      .sort({ createdAt: -1 })
      .skip((pageNum - 1) * limitNum)
      .limit(limitNum)
      .populate('user', 'name email role')
      .populate('order', 'total status orderType'),
    Transaction.countDocuments(filter),
  ]);

  res.json({
    success: true,
    data: transactions,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      pages: Math.ceil(total / limitNum),
    },
  });
});

// @desc   Mark a pending transaction as completed/failed/reversed
// @route  PATCH /api/transactions/:id/status
// @access Private/Admin
const updateTransactionStatus = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;

  const validStatuses = ['pending', 'completed', 'failed', 'reversed'];
  if (!validStatuses.includes(status)) {
    res.status(400);
    throw new Error(`status must be one of: ${validStatuses.join(', ')}`);
  }

  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400);
    throw new Error('Invalid transaction id');
  }

  const transaction = await Transaction.findById(id);
  if (!transaction) {
    res.status(404);
    throw new Error('Transaction not found');
  }

  transaction.status = status;
  if (status === 'completed') {
    transaction.confirmedBy = req.user._id;
    transaction.confirmedAt = new Date();
  }

  await transaction.save();

  res.json({ success: true, data: transaction });
});

module.exports = {
  createTransaction,
  getTransactionById,
  getMyTransactions,
  getAllTransactions,
  updateTransactionStatus,
};