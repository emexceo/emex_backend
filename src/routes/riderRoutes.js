const express = require("express");
const router = express.Router();

const { protect, authorize } = require("../middleware/auth");
const limits = require("../middleware/rateLimit");
const {
  getMyRiderProfile,
  setAvailability,
  updatePage,
  getRiderDashboard,
  getActiveOrders,
  advanceOrderStatus,
  getMyWaybills,
  getOpenWaybills,
  claimOpenWaybill,
  advanceWaybillStatus,
  requestPayout,
  getMyPayouts,
} = require("../controllers/riderController");

// Every route here operates on the logged-in rider's own profile.
router.use(protect, authorize("rider"));

router.get("/me", getMyRiderProfile);
router.get("/me/dashboard", getRiderDashboard);
router.get("/me/orders/active", getActiveOrders);

router.patch("/me/availability", setAvailability);
router.patch("/me/page", updatePage);
router.patch("/me/orders/:id/status", advanceOrderStatus);

// Channel 2: waybills clients send from the rider's public page
router.get("/me/waybills", getMyWaybills);
router.get("/me/waybills/open", getOpenWaybills);
router.post("/me/waybills/:waybillId/claim", claimOpenWaybill);
router.patch("/me/waybills/:waybillId/status", advanceWaybillStatus);

router.get("/me/payouts", getMyPayouts);
router.post("/me/payouts", limits.money, requestPayout);

module.exports = router;
