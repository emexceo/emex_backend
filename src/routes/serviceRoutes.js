const express = require("express");
const { protect, authorize } = require("../middleware/auth");
const {
  getServicesForVendor,
  getMyServices,
  createService,
  updateService,
  deleteService,
} = require("../controllers/serviceController");

const router = express.Router();

router.get("/mine", protect, authorize("vendor"), getMyServices);
router.get("/vendor/:vendorId", getServicesForVendor);
router.post("/", protect, authorize("vendor"), createService);
router.put("/:id", protect, authorize("vendor"), updateService);
router.delete("/:id", protect, authorize("vendor"), deleteService);

module.exports = router;
