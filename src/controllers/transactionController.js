const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');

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
    .populate('order', 'pricing.total status orderType');

  if (!transaction) {
    res.status(404);
    throw new Error('Transaction not found');
  }

  if (!['superadmin', 'finance'].includes(req.user.role) && String(transaction.user?._id || transaction.user) !== String(req.user._id)) {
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
      .populate('order', 'pricing.total status orderType'),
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
      .populate('order', 'pricing.total status orderType'),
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

  const validStatuses = ['pending', 'success', 'failed', 'reversed'];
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
  if (status === 'success') {
    transaction.confirmedBy = req.user._id;
    transaction.confirmedAt = new Date();
  }

  await transaction.save();

  res.json({ success: true, data: transaction });
});

module.exports = {
  getTransactionById,
  getMyTransactions,
  getAllTransactions,
  updateTransactionStatus,
};