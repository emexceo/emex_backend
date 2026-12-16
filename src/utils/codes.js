const crypto = require("crypto");

// No 0/O/1/I/L so codes survive being read out loud or typed from a screenshot.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function randomCode(length) {
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i += 1) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

/** Referral code a customer shares, e.g. "K7M2QX9P". */
const generateReferralCode = () => randomCode(8);

/** Rider's public page code, e.g. "R-4HT9WQ". */
const generateRiderCode = () => `R-${randomCode(6)}`;

/** Waybill id a client uses to track a package, e.g. "WB-7K3M9QX2TH" (~50 bits). */
const generateWaybillId = () => `WB-${randomCode(10)}`;

/** Paystack reference for a waybill payment (letters, digits and dashes only). */
const generateWaybillReference = () => `EMXWB-${crypto.randomBytes(12).toString("hex")}`;

/** Booking code a customer shows at the store, e.g. "BK-7K3M9Q". */
const generateBookingCode = () => `BK-${randomCode(6)}`;

/** Link code for a shared cart, e.g. "K7M2QX9PTH4W" (~60 bits, so it can't be guessed). */
const generateSharedCartCode = () => randomCode(12);

/** Paystack reference for a shared-cart payment attempt (letters, digits and dashes only). */
const generateSharedCartReference = () => `EMXSC-${crypto.randomBytes(12).toString("hex")}`;

/** Paystack reference for a booking payment (letters, digits and dashes only). */
const generateBookingReference = () => `EMXBK-${crypto.randomBytes(12).toString("hex")}`;

/** Paystack reference for a membership payment. */
const generateMembershipReference = () => `EMXMB-${crypto.randomBytes(12).toString("hex")}`;

/** Crypto hub order code a customer quotes to support, e.g. "CX-7K3M9Q2T". */
const generateCryptoOrderCode = () => `CX-${randomCode(8)}`;

const normalizeCode = (value) =>
  String(value || "")
    .trim()
    .toUpperCase();

module.exports = {
  generateReferralCode,
  generateRiderCode,
  generateWaybillId,
  generateWaybillReference,
  generateBookingCode,
  generateBookingReference,
  generateMembershipReference,
  generateCryptoOrderCode,
  generateSharedCartCode,
  generateSharedCartReference,
  normalizeCode,
};
