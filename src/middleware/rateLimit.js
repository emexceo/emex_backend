const rateLimit = require("express-rate-limit");
const { ipKeyGenerator } = require("express-rate-limit");

// Tests (and local load checks) can switch limiting off with DISABLE_RATE_LIMIT=true.
const make = (windowMs, limit, message, keyGenerator) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    skip: () => process.env.DISABLE_RATE_LIMIT === "true",
    message: { success: false, message },
    ...(keyGenerator ? { keyGenerator } : {}),
  });

// For routes behind login: count per account rather than per network, so
// several vendors behind one office or phone network don't share a limit.
const perUser = (req) => (req.user?._id ? `user:${req.user._id}` : ipKeyGenerator(req.ip));

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

module.exports = {
  global: make(MIN, 300, "Too many requests. Please slow down."),
  login: make(15 * MIN, 20, "Too many login attempts. Try again in a few minutes."),
  register: make(HOUR, 15, "Too many sign-ups from this network. Try again later."),
  resend: make(HOUR, 5, "Too many requests. Try again later."),
  forgotPassword: make(HOUR, 6, "Too many reset requests. Please try again in a while."),
  resetPassword: make(15 * MIN, 15, "Too many attempts. Please try again in a few minutes."),
  booking: make(HOUR, 20, "Too many booking requests. Please try again later."),
  cryptoOrder: make(HOUR, 20, "Too many crypto requests. Try again later.", perUser),
  money: make(HOUR, 15, "Too many payout requests. Try again later."),
  placeOrder: make(10 * MIN, 30, "Too many orders. Please wait a moment."),
  waybillSubmit: make(HOUR, 10, "Too many waybill requests. Try again later."),
  waybillQuote: make(10 * MIN, 40, "Too many price checks. Try again shortly."),
  waybillTrack: make(10 * MIN, 60, "Too many lookups. Try again shortly."),
  publicRead: make(MIN, 60, "Too many requests. Please slow down."),
  promoEvent: make(MIN, 120, "Too many requests. Please slow down."),
  promoCreate: make(HOUR, 20, "Too many promotion requests. Try again later."),
  sharedCartCreate: make(HOUR, 20, "Too many pay links created. Try again later."),
  sharedCartRead: make(MIN, 60, "Too many requests. Please slow down."),
  sharedCartPay: make(10 * MIN, 30, "Too many payment attempts. Try again shortly."),
  // The assistant costs money per question, so it is limited per vendor.
  aiChat: make(10 * MIN, 25, "You're asking questions very quickly. Please wait a few minutes and try again.", perUser),
  exportData: make(10 * MIN, 10, "Too many exports. Please try again in a few minutes.", perUser),
};
