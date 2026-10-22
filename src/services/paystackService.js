const axios = require("axios");
const crypto = require("crypto");

const PAYSTACK_BASE_URL = "https://api.paystack.co";

// The key is read on every request (not once at import) so it can be set or
// rotated without depending on module load order.
const paystackClient = axios.create({ baseURL: PAYSTACK_BASE_URL, timeout: 15000 });
paystackClient.interceptors.request.use((config) => {
  config.headers.Authorization = `Bearer ${process.env.PAYSTACK_SECRET_KEY}`;
  return config;
});

/**
 * Turns an axios failure into an Error that says whether Paystack gave a
 * definite answer (`definitive`: a 4xx, i.e. "no, I didn't do that") or not
 * (timeout, network error, 5xx: the outcome is unknown). That distinction
 * matters for transfers: only a definite refusal is safe to treat as failed.
 */
function paystackError(err, fallback) {
  const status = err.response?.status;
  const error = new Error(err.response?.data?.message || fallback);
  error.statusCode = status && status < 500 ? 400 : 502;
  error.definitive = Boolean(status && status < 500);
  return error;
}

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
    email: charge.customer?.email,
  };
}

/**
 * Validates that a webhook really came from Paystack. Pass the RAW request
 * body (a Buffer or string, not the parsed JSON) and the value of the
 * `x-paystack-signature` header.
 */
function isValidWebhookSignature(rawBody, signature) {
  if (!signature || !process.env.PAYSTACK_SECRET_KEY) return false;
  const expected = crypto
    .createHmac("sha512", process.env.PAYSTACK_SECRET_KEY)
    .update(rawBody)
    .digest("hex");

  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Payouts (Paystack Transfers)
// ---------------------------------------------------------------------------

const BANKS_TTL_MS = 24 * 60 * 60 * 1000;
let banksCache = { at: 0, list: null };

/** Nigerian banks as [{ name, code }], cached for a day (the list rarely changes). */
async function listBanks() {
  if (banksCache.list && Date.now() - banksCache.at < BANKS_TTL_MS) {
    return banksCache.list;
  }
  try {
    const { data } = await paystackClient.get("/bank", {
      params: { country: "nigeria", currency: "NGN", perPage: 200 },
    });
    const list = (data?.data || [])
      .map((b) => ({ name: b.name, code: String(b.code) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    banksCache = { at: Date.now(), list };
    return list;
  } catch (err) {
    throw paystackError(err, "Could not load the list of banks.");
  }
}

/** Looks up the account holder's name for a bank + 10-digit account number. */
async function resolveAccount(accountNumber, bankCode) {
  try {
    const { data } = await paystackClient.get("/bank/resolve", {
      params: { account_number: accountNumber, bank_code: bankCode },
    });
    return { accountName: data.data.account_name };
  } catch (err) {
    throw paystackError(err, "Could not verify this account.");
  }
}

/** Registers a bank account as a transfer recipient; returns its code. */
async function createTransferRecipient({ name, accountNumber, bankCode }) {
  try {
    const { data } = await paystackClient.post("/transferrecipient", {
      type: "nuban",
      name,
      account_number: accountNumber,
      bank_code: bankCode,
      currency: "NGN",
    });
    return data.data.recipient_code;
  } catch (err) {
    throw paystackError(err, "Could not register this bank account.");
  }
}

/**
 * Starts a transfer from your Paystack balance to a recipient.
 *
 * `reference` must be unique, 16-50 characters, lowercase letters, digits,
 * dashes or underscores. Paystack rejects a reused reference, which makes a
 * retried request safe.
 *
 * Returns { status, transferCode }. `status` is 'success' (rare, instant),
 * 'pending' (normal; the webhook delivers the final result) or 'otp' (your
 * account still requires OTP confirmation for transfers; see setup notes).
 */
async function initiateTransfer({ amountKobo, recipientCode, reference, reason }) {
  try {
    const { data } = await paystackClient.post("/transfer", {
      source: "balance",
      amount: amountKobo,
      recipient: recipientCode,
      reference,
      reason,
    });
    return {
      status: data.data.status,
      transferCode: data.data.transfer_code,
    };
  } catch (err) {
    throw paystackError(err, "Could not start the transfer.");
  }
}

module.exports = {
  verifyTransaction,
  isValidWebhookSignature,
  listBanks,
  resolveAccount,
  createTransferRecipient,
  initiateTransfer,
};