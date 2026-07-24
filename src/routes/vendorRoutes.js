const express = require("express");
const router = express.Router();
const upload = require("../middleware/upload");
const {
  getVendors,
  getVendorById,
  getMyVendorProfile,
  updateMyVendorProfile,
  toggleOpenStatus,
  getMyOpenStatus,
  uploadVendorLogo,
  uploadVendorCoverImage,
  approveVendor,
} = require("../controllers/vendorController");
const { protect, authorize } = require("../middleware/auth");

// Specific/static routes MUST come before "/:id" — otherwise Express matches
// "/me" as if "me" were the :id param, and Mongoose throws a CastError trying
// to treat the string "me" as an ObjectId.
router.get("/me", protect, authorize("vendor"), getMyVendorProfile);
router.put("/me", protect, authorize("vendor"), updateMyVendorProfile);
router.patch("/me/status", protect, authorize("vendor"), toggleOpenStatus);
router.get("/me/status", protect, authorize("vendor"), getMyOpenStatus);
router.post(
  "/me/logo",
  protect,
  authorize("vendor"),
  upload.single("image"),
  uploadVendorLogo,
);
router.post(
  "/me/cover",
  protect,
  authorize("vendor"),
  upload.single("image"),
  uploadVendorCoverImage,
);

// Public listing route
router.get("/", getVendors);

// Parameterized route goes LAST among GETs on this path shape
router.get("/:id", getVendorById);

router.patch("/:id/approve", protect, authorize("admin"), approveVendor);

module.exports = router;
