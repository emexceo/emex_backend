const axios = require("axios");

const KORAPAY_SECRET_KEY = process.env.KORAPAY_SECRET_KEY;
const KORAPAY_BASE_URL = "https://api.korapay.com/merchant/api/v1";

const korapayClient = axios.create({
  baseURL: KORAPAY_BASE_URL,
  headers: {
    Authorization: `Bearer ${KORAPAY_SECRET_KEY}`,
  },
});

/**
 * Confirms a charge with Korapay directly (rather than trusting the
 * frontend's onSuccess callback, which fires client-side and could be
 * spoofed). Returns the charge status and amount as Korapay sees them.
 */
async function verifyTransaction(reference) {
  const { data } = await korapayClient.get(`/charges/${reference}`);
  // Expected shape: { status: true, data: { status: 'success', amount, currency, reference, ... } }
  const charge = data?.data;
  if (!charge) {
    throw new Error("Korapay returned no charge data for this reference");
  }
  return {
    status: charge.status, // 'success' | 'failed' | 'processing' | ...
    amount: charge.amount,
    currency: charge.currency,
    reference: charge.reference,
  };
}

module.exports = { verifyTransaction };