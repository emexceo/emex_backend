const rateLimit = require("express-rate-limit");

// Tests (and local load checks) can switch limiting off with DISABLE_RATE_LIMIT=true.
const make = (windowMs, limit, message) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    skip: () => process.env.DISABLE_RATE_LIMIT === "true",
    message: { success: false, message },
  });

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

module.exports = {
  global: make(MIN, 300, "Too many requests. Please slow down."),
  login: make(15 * MIN, 20, "Too many login attempts. Try again in a few minutes."),
  register: make(HOUR, 15, "Too many sign-ups from this network. Try again later."),
  resend: make(HOUR, 5, "Too many requests. Try again later."),
  money: make(HOUR, 15, "Too many payout requests. Try again later."),
  placeOrder: make(10 * MIN, 30, "Too many orders. Please wait a moment."),
  waybillSubmit: make(HOUR, 10, "Too many waybill requests. Try again later."),
  waybillQuote: make(10 * MIN, 40, "Too many price checks. Try again shortly."),
  waybillTrack: make(10 * MIN, 60, "Too many lookups. Try again shortly."),
  publicRead: make(MIN, 60, "Too many requests. Please slow down."),
};
