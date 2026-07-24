const express = require('express');
const { createMenuItem, updateMenuItem, deleteMenuItem, getMenuForVendor } = require('../controllers/menuController');
const { protect, authorize } = require('../middleware/auth');

const router = express.Router();

router.post('/', protect, authorize('vendor'), createMenuItem);
router.get('/vendor/:vendorId', getMenuForVendor);
router.put('/:id', protect, authorize('vendor'), updateMenuItem);
router.delete('/:id', protect, authorize('vendor'), deleteMenuItem);

module.exports = router;
