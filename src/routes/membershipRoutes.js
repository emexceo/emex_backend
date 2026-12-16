const express = require("express");
const { protect, authorize } = require("../middleware/auth");
const limits = require("../middleware/rateLimit");
const c = require("../controllers/membershipController");

const router = express.Router();

router.get("/mine", protect, authorize("customer"), c.mine);
router.get("/vendor", protect, authorize("vendor"), c.vendorList);
router.post("/", protect, authorize("customer"), limits.booking, c.buy);
router.post("/:id/confirm", protect, authorize("customer"), limits.booking, c.confirm);

module.exports = router;
