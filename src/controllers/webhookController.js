const crypto = require('crypto');
const Transaction = require('../models/Transaction');
const User = require('../models/User');

const KORAPAY_SECRET_KEY = process.env.KORAPAY_SECRET_KEY;

/**
 * Korapay signs webhooks with an HMAC-SHA256 of the `data` object only,
 * using your secret key, in the `x-korapay-signature` header.
 * https://developers.korapay.com/docs/webhooks
 */
function isValidKorapaySignature(req) {
  const signature = req.headers['x-korapay-signature'];
  if (!signature) return false;

  const expected = crypto
    .createHmac('sha256', KORAPAY_SECRET_KEY)
    .update(JSON.stringify(req.body.data))
    .digest('hex');

  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// @desc   Korapay payment webhook. Normally just resolves the Transaction
//         row created via POST /api/transactions when payment was
//         initiated — but if a successful charge arrives with no matching
//         row (e.g. createTransaction was never called, or failed), this
//         inserts one so a completed payment is never left unrecorded.
// @route  POST /api/webhooks/korapay
// @access Public (signature-verified, not session-authenticated)
const handleKorapayWebhook = async (req, res) => {
  if (!isValidKorapaySignature(req)) {
    console.warn('Rejected Korapay webhook with invalid signature');
    return res.status(401).json({ success: false, message: 'Invalid signature' });
  }

  // Ack immediately so Korapay doesn't retry — do the work after responding.
  res.status(200).json({ success: true });

  const event = req.body.event; // e.g. 'charge.success', 'charge.failed'
  const charge = req.body.data;

  console.log(event, charge)
  if (!charge?.reference) return;

  

  const isSuccess = event === 'charge.success' && charge.status === 'success';

  try {
    const existing = await Transaction.findOne({ reference: charge.reference });

    if (existing) {
      // Idempotent: already resolved, nothing to do.
      if (existing.status === 'completed' || existing.status === 'failed') return;

      const amountMatches = Math.abs(charge.amount - existing.amount) < 1;
      const finalStatus = isSuccess && amountMatches ? 'completed' : 'failed';

      existing.status = finalStatus;
      if (finalStatus === 'completed') existing.confirmedAt = new Date();
      existing.metadata = {
        ...existing.metadata,
        korapayEvent: event,
        korapayStatus: charge.status,
        verifiedAmount: charge.amount,
        currency: charge.currency,
      };
      await existing.save();
      return;
    }

    // No row yet. Only worth inserting for a genuine success — a webhook
    // for a charge that never had a transaction AND failed isn't something
    // we can usefully record (no order, no amount context to trust).
    if (!isSuccess) {
      console.warn(`Webhook for unknown reference (no existing transaction): ${charge.reference}`);
      return;
    }

    // Korapay echoes back the customer's email in most charge payloads —
    // used to resolve the required `user` field since the webhook has no
    // other way to know who paid. If this lookup fails, log loudly rather
    // than silently dropping a completed payment.
    const customerEmail = charge.customer?.email;
    const user = customerEmail ? await User.findOne({ email: customerEmail }) : null;

    if (!user) {
      console.error(
        `Could not insert transaction for reference ${charge.reference}: no user found for email ${customerEmail}. Payment succeeded but is UNRECORDED — needs manual reconciliation.`,
      );
      return;
    }

    await Transaction.create({
      user: user._id,
      type: 'order_payment',
      order: null, // unknown at this point — link it manually if you can trace it back
      amount: charge.amount,
      currency: charge.currency || 'NGN',
      method: 'card', // no 'korapay' option in your enum yet — add one if you want this distinguished from generic card payments
      status: 'completed',
      reference: charge.reference,
      confirmedAt: new Date(),
      metadata: {
        korapayEvent: event,
        korapayStatus: charge.status,
        insertedByWebhook: true, // flags that this bypassed the normal createTransaction path
      },
    });
  } catch (err) {
    console.error('Error processing Korapay webhook:', err);
  }
};

module.exports = { handleKorapayWebhook };