const express = require("express");
const limits = require("../middleware/rateLimit");
const {
  getPublicRider,
  quoteWaybill,
  submitWaybill,
  confirmWaybill,
  trackWaybill,
} = require("../controllers/waybillController");

// No login: these are for a rider's own clients.
const router = express.Router();

router.get("/riders/:code", limits.publicRead, getPublicRider);
router.post("/waybills/quote", limits.waybillQuote, quoteWaybill);
router.post("/waybills", limits.waybillSubmit, submitWaybill);
router.post("/waybills/:waybillId/confirm", limits.waybillTrack, confirmWaybill);
router.get("/waybills/:waybillId", limits.waybillTrack, trackWaybill);

module.exports = router;
