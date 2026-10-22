const express = require('express');
const {
  getOrderQuote,
  placeOrder,
  getMyOrders,
  getVendorOrders,
  getRiderOrders,
  getOrderById,
  updateOrderStatusByVendor,
  assignRider,
  updateOrderStatusByRider,
  cancelOrder,
} = require('../controllers/orderController');
const { protect, authorize } = require('../middleware/auth');
const limits = require('../middleware/rateLimit');

const router = express.Router();

router.post('/quote', protect, authorize('customer'), getOrderQuote);
router.post('/', protect, authorize('customer'), limits.placeOrder, placeOrder);
router.get('/my', protect, authorize('customer'), getMyOrders);
router.get('/vendor', protect, authorize('vendor'), getVendorOrders);
router.get('/rider', protect, authorize('rider'), getRiderOrders);
router.get('/:id', protect, getOrderById);
router.patch('/:id/status', protect, authorize('vendor'), updateOrderStatusByVendor);
router.post('/:id/assign-rider', protect, authorize('vendor'), assignRider);
router.patch('/:id/rider-status', protect, authorize('rider'), updateOrderStatusByRider);
router.patch('/:id/cancel', protect, authorize('customer'), cancelOrder);

module.exports = router;