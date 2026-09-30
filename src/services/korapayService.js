const axios = require("axios");
const crypto = require("crypto");

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY;
const PAYSTACK_BASE_URL = "https://api.paystack.co";

const paystackClient = axios.create({
  baseURL: PAYSTACK_BASE_URL,
  timeout: 15000,
  headers: {
    Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
  },
});

/**
 * Confirms a charge with Paystack directly (rather than trusting the
 * frontend's callback, which fires client-side and could be spoofed).
 * Returns the charge status and amount as Paystack sees them.
 *
 * NOTE: Paystack reports amounts in kobo. `amount` below is converted to
 * naira so it compares directly against your order total; the raw kobo
 * value is also returned as `amountKobo`.
 */
async function verifyTransaction(reference) {
  let data;
  try {
    ({ data } = await paystackClient.get(
      `/transaction/verify/${encodeURIComponent(reference)}`,
    ));
  } catch (err) {
    // Paystack answers unknown references with an HTTP error and a message.
    const message = err.response?.data?.message;
    throw new Error(
      message
        ? `Paystack verification failed: ${message}`
        : "Could not reach Paystack to verify this payment",
    );
  }

  // Expected shape: { status: true, message, data: { status: 'success', amount, currency, reference, ... } }
  const charge = data?.data;
  if (!data?.status || !charge) {
    throw new Error("Paystack returned no transaction data for this reference");
  }

  return {
    status: charge.status, // 'success' | 'failed' | 'abandoned' | 'ongoing' | 'pending' | 'reversed'
    amount: charge.amount / 100, // kobo -> naira
    amountKobo: charge.amount,
    currency: charge.currency,
    reference: charge.reference,
  };
}

/**
 * Validates that a webhook really came from Paystack. Pass the RAW request
 * body (a Buffer or string, not the parsed JSON) and the value of the
 * `x-paystack-signature` header.
 */
function isValidWebhookSignature(rawBody, signature) {
  if (!signature) return false;
  const expected = crypto
    .createHmac("sha512", PAYSTACK_SECRET_KEY)
    .update(rawBody)
    .digest("hex");

  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { verifyTransaction, isValidWebhookSignature };