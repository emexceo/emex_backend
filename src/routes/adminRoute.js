const express = require('express');
const { protect } = require('../middleware/auth'); // your existing auth middleware
const c = require('../controllers/adminController');
const promo = require('../controllers/promotionController');
const crypto = require('../controllers/cryptoController');
const bookingAdmin = require('../controllers/bookingAdminController');

const router = express.Router();

const allow = (...roles) => (req, res, next) => {
  if (roles.includes(req.user?.role)) return next();
  res.status(403);
  next(new Error('Your role cannot access this resource'));
};

const ANY_ADMIN = ['superadmin', 'finance', 'logistics', 'manager'];
router.use(protect);

router.get('/stats', allow(...ANY_ADMIN), c.getStats);

router.get('/vendors', allow('superadmin', 'manager'), c.getVendors);
router.patch('/vendors/:id/approve', allow('superadmin', 'manager'), c.approveVendor);

router.get('/orders', allow('superadmin', 'manager', 'logistics'), c.getOrders);
router.patch('/orders/:id/rider', allow('superadmin', 'logistics'), c.assignRider);
router.get('/riders', allow('superadmin', 'logistics'), c.getRiders);
router.patch('/riders/:id/approve', allow('superadmin', 'logistics'), c.approveRider);

router.get('/withdrawals', allow('superadmin', 'finance'), c.getWithdrawals);
router.patch('/withdrawals/:id', allow('superadmin', 'finance'), c.updateWithdrawal);
router.get('/waybills', allow('superadmin', 'logistics', 'finance'), c.getWaybills);
router.patch('/waybills/:id/refunded', allow('superadmin', 'finance'), c.markWaybillRefunded);
router.get('/transactions', allow('superadmin', 'finance'), c.getTransactions);

router.get('/promotions', allow('superadmin', 'manager', 'finance'), promo.adminList);
router.post('/promotions/featured', allow('superadmin', 'manager'), promo.adminFeature);
router.patch('/promotions/:id', allow('superadmin', 'manager'), promo.adminSetDisabled);

// Crypto Hub: run by the platform's finance team
router.get('/crypto/settings', allow('superadmin', 'finance'), crypto.getSettings);
router.put('/crypto/settings', allow('superadmin', 'finance'), crypto.updateSettings);
router.get('/crypto/offers', allow('superadmin', 'finance'), crypto.listOffers);
router.post('/crypto/offers', allow('superadmin', 'finance'), crypto.createOffer);
router.put('/crypto/offers/:id', allow('superadmin', 'finance'), crypto.updateOffer);
router.delete('/crypto/offers/:id', allow('superadmin', 'finance'), crypto.deleteOffer);
router.get('/crypto/orders', allow('superadmin', 'finance'), crypto.adminOrders);
router.patch('/crypto/orders/:id', allow('superadmin', 'finance'), crypto.adminUpdateOrder);

// Booking refunds and the platform's 10% on services
router.get('/bookings', allow('superadmin', 'finance'), bookingAdmin.list);
router.patch('/bookings/:id/refunded', allow('superadmin', 'finance'), bookingAdmin.markRefunded);

module.exports = router;