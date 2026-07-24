const crypto = require('crypto');
const Order = require('../models/Order');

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

// @desc   Korapay payment webhook — finalizes orders left pending after
//         placeOrder's synchronous verification (e.g. charge settled late,
//         or the verify call to Korapay failed transiently)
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
  if (!charge?.reference) return;

  try {
    const order = await Order.findOne({ 'payment.reference': charge.reference });
    if (!order) {
      console.warn(`Webhook for unknown reference: ${charge.reference}`);
      return;
    }

    // Idempotent: if we've already resolved this payment, skip.
    if (order.payment.status === 'paid' || order.payment.status === 'failed') return;

    const amountMatches = Math.abs(charge.amount - order.pricing.total) < 1;
    const isSuccess = event === 'charge.success' && charge.status === 'success' && amountMatches;

    order.payment.status = isSuccess ? 'paid' : 'failed';
    await order.save();

    const io = req.app.get('io');
    if (io) io.to(`order:${order._id}`).emit('order:update', order);
  } catch (err) {
    console.error('Error processing Korapay webhook:', err);
  }
};

module.exports = { handleKorapayWebhook };