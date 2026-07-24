const express = require("express");
const { handleKorapayWebhook } = require("../controllers/webhookController");

const router = express.Router();

// No auth middleware here on purpose — Korapay calls this directly and
// can't send your app's auth tokens. handleKorapayWebhook verifies the
// x-korapay-signature header instead.
router.post("/", handleKorapayWebhook);

module.exports = router;