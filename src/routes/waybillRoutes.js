const express = require("express");
const limits = require("../middleware/rateLimit");
const {
  getPublicRider,
  listPublicRiders,
  quoteWaybill,
  submitWaybill,
  confirmWaybill,
  trackWaybill,
  cancelWaybill,
} = require("../controllers/waybillController");

// No login: these are for a rider's own clients.
const router = express.Router();

router.get("/riders", limits.publicRead, listPublicRiders); // before "/riders/:code"
router.get("/riders/:code", limits.publicRead, getPublicRider);
router.post("/waybills/quote", limits.waybillQuote, quoteWaybill);
router.post("/waybills", limits.waybillSubmit, submitWaybill);
router.post("/waybills/:waybillId/confirm", limits.waybillTrack, confirmWaybill);
router.post("/waybills/:waybillId/cancel", limits.waybillTrack, cancelWaybill);
router.get("/waybills/:waybillId", limits.waybillTrack, trackWaybill);

module.exports = router;
