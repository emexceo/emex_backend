const express = require("express");
const router = express.Router();
const upload = require("../middleware/upload");
const {
  getVendors,
  getVendorMeta,
  getVendorById,
  getMyVendorProfile,
  updateMyVendorProfile,
  toggleOpenStatus,
  getMyOpenStatus,
  uploadVendorLogo,
  uploadVendorCoverImage,
  approveVendor,
  getVendorAnalyticsHandler,
  getVendorOrderHistoryHandler,
  getVendorWalletHistoryHandler,
  getVendorWalletHandler,
  exportVendorOrdersHandler,
  getAIStatusHandler,
  aiChatHandler,
} = require("../controllers/vendorController");
const limits = require("../middleware/rateLimit");
const { protect, authorize } = require("../middleware/auth");
const {
  getBanks,
  resolveBankAccount,
  getPayoutAccount,
  createWithdrawal,
} = require("../controllers/Withdrawalcontroller");
const { getVendorReviews, getMyReviewStatus, upsertReview } = require("../controllers/reviewcontroller");
const { trackVisit} = require("../controllers/Visitcontroller")

router.get("/me", protect, authorize("vendor"), getMyVendorProfile);
router.put("/me", protect, authorize("vendor"), updateMyVendorProfile);
router.get("/me/banks", protect, getBanks);
router.get("/me/banks/resolve", protect, resolveBankAccount);
router.get("/me/payout-account", protect, getPayoutAccount);
router.post("/me/withdrawals", protect, createWithdrawal);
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
router.get("/meta", getVendorMeta); // before "/:id" so "meta" isn't read as an id
router.get("/", getVendors);
router.get(
  "/me/analytics",
  protect,
  authorize("vendor"),
  getVendorAnalyticsHandler,
);
router.get("/me/analytics/orders", protect, authorize("vendor"), getVendorOrderHistoryHandler);
router.get("/me/analytics/export", protect, authorize("vendor"), limits.exportData, exportVendorOrdersHandler);
router.get("/me/wallet", protect, authorize("vendor"), getVendorWalletHandler);
router.get("/me/wallet/transactions", protect, authorize("vendor"), getVendorWalletHistoryHandler);

// AI business assistant
router.get("/me/ai/status", protect, authorize("vendor"), getAIStatusHandler);
router.post("/me/ai/chat", protect, authorize("vendor"), limits.aiChat, aiChatHandler);

//Vendor's customer visit tracking
router.post("/:id/visit", trackVisit);

//Vendor review routes
router.get("/:id/reviews", protect, authorize("customer"), getVendorReviews);
router.get("/:id/reviews/me", protect, authorize("customer"), getMyReviewStatus);
router.put("/:id/reviews", protect, authorize("customer"), upsertReview);


// Parameterized route goes LAST among GETs on this path shape
router.get("/:id", getVendorById);

router.patch("/:id/approve", protect, authorize("superadmin", "manager"), approveVendor);

module.exports = router;
