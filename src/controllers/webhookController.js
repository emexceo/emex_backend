const mongoose = require('mongoose');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const Waybill = require('../models/Waybill');
const Withdrawal = require('../models/Withdrawal');
const Payout = require('../models/Payout');
const Promotion = require('../models/Promotion');
const SharedCart = require('../models/SharedCart');
const Booking = require('../models/Booking');
const Membership = require('../models/Membership');
const { confirmPayment, WaybillError } = require('../services/waybillService');
const { settlePayout } = require('../services/payouts');
const promotions = require('../services/promotionService');
const sharedCarts = require('../services/sharedCartService');
const { confirmBookingPayment, BookingError } = require('../services/bookingService');
const { confirmMembershipPayment } = require('../services/membershipService');
// The helper from the Paystack service module (HMAC-SHA512 check). Adjust the path.
const { isValidWebhookSignature } = require('../services/paystackService');

/**
 * Paystack signs the RAW request body (HMAC-SHA512, your secret key) and
 * sends the result in the `x-paystack-signature` header. Re-serialising a
 * parsed body can change whitespace/key order and break the match, so this
 * route must keep the raw bytes. Either:
 *   - mount `express.raw({ type: 'application/json' })` on this route, or
 *   - use `express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } })`
 * Both are supported below.
 */
function getRawBody(req) {
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
  if (Buffer.isBuffer(req.body)) return req.body;
  return null;
}

/** Reads a value out of the `metadata.custom_fields` the checkout sends. */
function getCustomField(metadata, name) {
  const fields = metadata?.custom_fields;
  if (!Array.isArray(fields)) return undefined;
  return fields.find((f) => f?.variable_name === name)?.value;
}

/** Best-effort link from the payer's email back to a user. */
async function findUserId(email) {
  if (!email) return null;
  const user = await User.findOne({ email: email.toLowerCase() }).select('_id');
  return user?._id ?? null;
}

/**
 * Resolves the Transaction for a successful charge. Normally the row doesn't
 * exist yet (or was just created by POST /api/orders), so this inserts one if
 * needed, and is safe to run repeatedly (Paystack retries, and this races
 * with placeOrder).
 */
async function handleChargeSuccess(data) {
  const { reference } = data;

  if (data.status !== 'success') {
    console.warn(`charge.success with status "${data.status}" for ${reference}; ignoring`);
    return;
  }

  // A waybill payment: confirm it here too, so a client who pays and then
  // closes the tab still ends up with a paid waybill.
  const waybill = await Waybill.findOne({ 'payment.reference': reference });
  if (waybill) {
    try {
      await confirmPayment(waybill, {
        status: 'success',
        currency: data.currency,
        amountKobo: data.amount,
      });
    } catch (err) {
      if (err instanceof WaybillError) {
        // Wrong amount: log it for finance, but don't make Paystack retry forever.
        console.error(`Waybill webhook rejected for ${reference}: ${err.message}`);
        return;
      }
      throw err;
    }
    return;
  }

  // A billboard promotion: switch it on even if the store closed the tab.
  const promotion = await Promotion.findOne({ 'payment.reference': reference });
  if (promotion) {
    try {
      await promotions.confirmPayment(promotion, {
        status: 'success',
        currency: data.currency,
        amountKobo: data.amount,
      });
    } catch (err) {
      if (err instanceof promotions.PromotionError) {
        console.error(`Promotion webhook rejected for ${reference}: ${err.message}`);
        return;
      }
      throw err;
    }
    return;
  }

  // Someone paying for a shared cart: make the order even if they closed the tab.
  const sharedCart = await SharedCart.findOne({ 'payment.references': reference });
  if (sharedCart) {
    try {
      await sharedCarts.finalizePayment(sharedCart, {
        status: 'success',
        currency: data.currency,
        amountKobo: data.amount,
        reference,
      });
    } catch (err) {
      // Wrong amount, sold out, or "still processing": logged, and Paystack is
      // not asked to retry (a refund-flagged payment is already recorded).
      if (err instanceof sharedCarts.SharedCartError) {
        console.error(`Shared cart webhook for ${reference}: ${err.message}`);
        return;
      }
      throw err;
    }
    return;
  }

  // A booking payment: confirm it even if the customer closed the tab.
  const booking = await Booking.findOne({ 'payment.reference': reference });
  if (booking) {
    try {
      await confirmBookingPayment(booking, { status: 'success', currency: data.currency, amountKobo: data.amount });
    } catch (err) {
      // Wrong amount: logged for finance, and Paystack is not asked to retry forever.
      if (err instanceof BookingError) {
        console.error(`Booking webhook rejected for ${reference}: ${err.message}`);
        return;
      }
      throw err;
    }
    return;
  }

  // A membership payment.
  const membership = await Membership.findOne({ 'payment.reference': reference });
  if (membership) {
    try {
      await confirmMembershipPayment(membership, { status: 'success', currency: data.currency, amountKobo: data.amount });
    } catch (err) {
      if (err instanceof BookingError) {
        console.error(`Membership webhook rejected for ${reference}: ${err.message}`);
        return;
      }
      throw err;
    }
    return;
  }

  let transaction = await Transaction.findOne({ reference });

  if (!transaction) {
    const vendorId = getCustomField(data.metadata, 'vendor_id');

    try {
      await Transaction.create({
        user: await findUserId(data.customer?.email),
        vendor: mongoose.isValidObjectId(vendorId) ? vendorId : undefined,
        type: 'order_payment',
        order: null, // linked later by POST /api/orders
        amount: data.amount / 100, // Paystack sends kobo
        currency: data.currency || 'NGN',
        method: 'paystack', // add 'paystack' to your Transaction method enum
        status: 'success',
        reference,
        confirmedAt: new Date(),
        metadata: {
          paystackEvent: 'charge.success',
          paystackStatus: data.status,
          paystackId: data.id,
          channel: data.channel, // card, bank, ussd, qr, mobile_money, bank_transfer...
          insertedByWebhook: true,
        },
      });
      return;
    } catch (err) {
      // placeOrder (or a concurrent retry) created it between our read and
      // write. That's fine, fall through and resolve the existing row.
      if (err.code !== 11000) throw err;
      transaction = await Transaction.findOne({ reference });
      if (!transaction) throw err;
    }
  }

  // Idempotent: already resolved, nothing to do.
  if (transaction.status === 'success' || transaction.status === 'failed') return;

  // Compare in kobo to avoid float issues.
  const amountMatches =
    Math.round(transaction.amount * 100) === data.amount &&
    data.currency === (transaction.currency || 'NGN');

  if (!amountMatches) {
    console.warn(
      `Paystack amount mismatch for ${reference}: paid ${data.amount} ${data.currency}, expected ${Math.round(transaction.amount * 100)} kobo`,
    );
  }

  transaction.status = amountMatches ? 'success' : 'failed';
  if (amountMatches) transaction.confirmedAt = new Date();
  transaction.metadata = {
    ...transaction.metadata,
    paystackEvent: 'charge.success',
    paystackStatus: data.status,
    paystackId: data.id,
    channel: data.channel,
    verifiedAmount: data.amount / 100,
    currency: data.currency,
  };
  await transaction.save();
}

/**
 * Final result of a payout we asked Paystack to send (vendor withdrawals,
 * rider payouts and referral withdrawals all use transfers).
 */
async function handleTransferEvent(event, data) {
  const reference = data.reference;
  if (!reference) return;

  const success = event === 'transfer.success';

  const withdrawal = await Withdrawal.findOne({ reference });
  if (withdrawal) {
    if (['completed', 'failed'].includes(withdrawal.status)) return; // already final
    withdrawal.status = success ? 'completed' : 'failed';
    withdrawal.inFlight = false;
    if (success) withdrawal.completedAt = new Date();
    else withdrawal.failureReason = data.reason || event;
    await withdrawal.save();
    return;
  }

  const payout = await Payout.findOne({ reference });
  if (payout) {
    await settlePayout(payout, success ? 'completed' : 'failed', { reason: data.reason || event });
    return;
  }
  console.warn(`${event} for unknown reference ${reference}`);
}

// @desc   Paystack payment webhook. Resolves (or records) the Transaction for
//         a successful charge so a completed payment is never left unrecorded.
// @route  POST /api/webhooks/paystack
// @access Public (signature-verified, not session-authenticated)
const handlePaystackWebhook = async (req, res) => {
  const rawBody = getRawBody(req);
 
  if (!rawBody) {
    // Setup problem, not a bad request: every webhook would fail the same way.
    console.error(
      'Paystack webhook: raw body unavailable. Mount express.raw() on this route or capture req.rawBody via express.json({ verify }).',
    );
    return res.status(500).json({ success: false, message: 'Webhook misconfigured' });
  }

  if (!isValidWebhookSignature(rawBody, req.headers['x-paystack-signature'])) {
    console.warn('Rejected Paystack webhook with invalid signature');
    return res.status(401).json({ success: false, message: 'Invalid signature' });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return res.status(400).json({ success: false, message: 'Invalid JSON' });
  }

  const { event, data } = payload;

  const isTransfer = ['transfer.success', 'transfer.failed', 'transfer.reversed'].includes(event);

  // Only charges and transfers matter here. Acknowledge everything else so
  // Paystack doesn't keep retrying events we don't handle.
  if ((event !== 'charge.success' && !isTransfer) || !data?.reference) {
    return res.status(200).json({ success: true });
  }

  try {
    if (isTransfer) await handleTransferEvent(event, data);
    else await handleChargeSuccess(data);
    return res.status(200).json({ success: true });
  } catch (err) {
    // A non-2xx response makes Paystack retry (every few minutes at first,
    // then hourly, for up to 72 hours), which is what we want for a DB error.
    // handleChargeSuccess is idempotent, so retries are safe.
    console.error('Error processing Paystack webhook:', err);
    return res.status(500).json({ success: false });
  }
};

module.exports = { handlePaystackWebhook, handleChargeSuccess, handleTransferEvent };