const express = require("express");
const { protect, authorize } = require("../middleware/auth");
const limits = require("../middleware/rateLimit");
const c = require("../controllers/bookingController");

const router = express.Router();

router.get("/availability", limits.publicRead, c.availability);

// Customer
router.post("/quote", protect, authorize("customer"), limits.publicRead, c.quote);
router.post("/", protect, authorize("customer"), limits.booking, c.create);
router.post("/:id/pay", protect, authorize("customer"), limits.booking, c.pay);
router.post("/:id/confirm", protect, authorize("customer"), limits.booking, c.confirm);
router.get("/mine", protect, authorize("customer"), c.mine);
router.patch("/:id/cancel", protect, authorize("customer"), c.cancel);

// Store (fixed paths first so they aren't read as an :id)
router.get("/vendor/summary", protect, authorize("vendor"), c.vendorSummary);
router.get("/vendor", protect, authorize("vendor"), c.vendorList);
router.patch("/:id/status", protect, authorize("vendor"), c.vendorSetStatus);

module.exports = router;
