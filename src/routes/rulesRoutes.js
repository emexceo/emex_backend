const express = require("express");
const { protect, authorize } = require("../middleware/auth");
const limits = require("../middleware/rateLimit");
const c = require("../controllers/rulesController");

const router = express.Router();

router.get("/meta", limits.publicRead, c.meta);
router.get("/mine", protect, authorize("vendor"), c.getMine);
router.put("/mine", protect, authorize("vendor"), c.updateMine);
router.get("/vendor/:vendorId", limits.publicRead, c.getPublic);

module.exports = router;
