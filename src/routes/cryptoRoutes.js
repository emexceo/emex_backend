const express = require("express");
const { protect, authorize } = require("../middleware/auth");
const limits = require("../middleware/rateLimit");
const c = require("../controllers/cryptoController");

// Customer side of the Crypto Hub. Admin management lives in adminRoute.js.
const router = express.Router();

router.get("/hub", limits.publicRead, c.hub);
router.get("/orders/mine", protect, authorize("customer"), c.mine);
router.post("/orders", protect, authorize("customer"), limits.cryptoOrder, c.createOrder);
router.get("/orders/:id", protect, authorize("customer"), c.getOne);
router.post("/orders/:id/submit", protect, authorize("customer"), limits.cryptoOrder, c.submit);
router.post("/orders/:id/cancel", protect, authorize("customer"), limits.cryptoOrder, c.cancel);

module.exports = router;
