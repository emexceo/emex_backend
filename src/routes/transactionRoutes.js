const express = require('express');
const router = express.Router();
const {
  getTransactionById,
  getMyTransactions,
  getAllTransactions,
  updateTransactionStatus,
} = require('../controllers/transactionController');
const { protect, authorize } = require('../middleware/auth');

// Transactions are written by the server (checkout, webhooks, payouts), never
// by the client, so there is no create route.
const FINANCE = ['superadmin', 'finance'];

router.get('/me', protect, getMyTransactions);
router.get('/', protect, authorize(...FINANCE), getAllTransactions);
router.get('/:id', protect, getTransactionById);
router.patch('/:id/status', protect, authorize(...FINANCE), updateTransactionStatus);

module.exports = router;
