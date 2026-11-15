const express = require("express");
const limits = require("../middleware/rateLimit");
const { protect, authorize } = require("../middleware/auth");
const c = require("../controllers/sharedCartController");

const router = express.Router();

// Public: whoever holds the link. No account needed. Declared first so
// "public" is never read as a code.
router.get("/public/:code", limits.sharedCartRead, c.view);
router.post("/public/:code/pay", limits.sharedCartPay, c.pay);
router.post("/public/:code/confirm", limits.sharedCartPay, c.confirm);

// The customer who owns the cart.
router.post("/", protect, authorize("customer"), limits.sharedCartCreate, c.create);
router.get("/mine", protect, authorize("customer"), c.mine);
router.get("/:code/status", protect, authorize("customer"), c.status);
router.post("/:code/cancel", protect, authorize("customer"), c.cancel);

module.exports = router;
