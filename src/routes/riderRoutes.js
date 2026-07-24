const express = require('express');
const { getMyRiderProfile, setAvailability, updateLocation } = require('../controllers/riderController');
const { protect, authorize } = require('../middleware/auth');

const router = express.Router();

router.get('/me', protect, authorize('rider'), getMyRiderProfile);
router.patch('/me/availability', protect, authorize('rider'), setAvailability);
router.patch('/me/location', protect, authorize('rider'), updateLocation);

module.exports = router;
