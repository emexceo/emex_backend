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
  normalizeCode,
};
