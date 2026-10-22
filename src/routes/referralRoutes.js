const express = require("express");
const { protect } = require("../middleware/auth");
const limits = require("../middleware/rateLimit");
const { getMyReferrals, withdrawPoints } = require("../controllers/referralController");
const { getBanks, resolveBank } = require("../controllers/bankController");

const router = express.Router();

router.get("/referrals/me", protect, getMyReferrals);
router.post("/referrals/withdraw", protect, limits.money, withdrawPoints);

// Bank lookups used by rider payouts and referral withdrawals
router.get("/banks", protect, getBanks);
router.get("/banks/resolve", protect, limits.publicRead, resolveBank);

module.exports = router;
