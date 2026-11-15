const express = require("express");
const upload = require("../middleware/upload");
const limits = require("../middleware/rateLimit");
const { protect, authorize } = require("../middleware/auth");
const c = require("../controllers/promotionController");

const router = express.Router();

// Public: the billboard itself.
router.get("/plans", c.getPlans);
router.get("/billboard", limits.publicRead, c.getBillboard);
router.post("/:id/view", limits.promoEvent, c.trackView);
router.post("/:id/click", limits.promoEvent, c.trackClick);

// Stores buying and managing slides.
router.get("/mine", protect, authorize("vendor"), c.mine);
router.post("/upload-image", protect, authorize("vendor"), upload.single("image"), c.uploadImage);
router.post("/", protect, authorize("vendor"), limits.promoCreate, c.create);
router.post("/:id/confirm", protect, authorize("vendor"), c.confirm);
router.delete("/:id", protect, authorize("vendor"), c.removeDraft);

module.exports = router;
