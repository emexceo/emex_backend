const express = require('express');
const router = express.Router();
 
const { protect, authorize } = require('../middleware/auth'); 
 
const {
  getMyRiderProfile,
  setAvailability,
  getRiderDashboard,
  getActiveOrders,
  advanceOrderStatus,
  requestPayout,
} = require('../controllers/riderController'); // all seven should live together once riderController.additions.js is merged in
 
// Every route here operates on the logged-in rider's own profile — no :id
// params on the top-level resource, so there's no ordering conflict the
// way /api/vendors/:id vs /api/vendors/me had. Kept static-first anyway
// for consistency with the rest of the app. The one :id param (order id
// inside .../orders/:id/status) is nested under 'me', not a sibling of a
// '/:id' rider route, so it can't be shadowed the same way.
router.get('/me', protect, authorize('rider'), getMyRiderProfile);
router.get('/me/dashboard', protect, authorize('rider'), getRiderDashboard);
router.get('/me/orders/active', protect, authorize('rider'), getActiveOrders);
 
router.patch('/me/availability', protect, authorize('rider'), setAvailability);
router.patch('/me/orders/:id/status', protect, authorize('rider'), advanceOrderStatus);
 
router.post('/me/payouts', protect, authorize('rider'), requestPayout);
 
module.exports = router;
 
