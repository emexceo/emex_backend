const express = require('express');
const router = express.Router();
const {
  createTransaction,
  getTransactionById,
  getMyTransactions,
  getAllTransactions,
  updateTransactionStatus,
} = require('../controllers/transactionController');
const { protect, authorize } = require('../middleware/auth'); // assumes an `authorize(...roles)` middleware exists

router.post('/', protect, createTransaction);
router.get('/me', protect, getMyTransactions);
router.get('/:id', protect, getTransactionById);

router.get('/', protect, authorize('admin'), getAllTransactions);
router.patch('/:id/status', protect, authorize('admin'), updateTransactionStatus);

module.exports = router;