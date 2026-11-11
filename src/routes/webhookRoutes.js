const express = require("express");
const { handlePaystackWebhook } = require("../controllers/webhookController");

const router = express.Router();

// No auth middleware here on purpose — paystack calls this directly and
// can't send your app's auth tokens. handleKorapayWebhook verifies the
// x-korapay-signature header instead.
router.post("/", handlePaystackWebhook);

module.exports = router;