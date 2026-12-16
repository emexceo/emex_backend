const mongoose = require("mongoose");
const Booking = require("../models/Booking");
const Service = require("../models/Service");
const Vendor = require("../models/Vendor");
const VendorRules = require("../models/VendorRules");
const Membership = require("../models/Membership");
const Transaction = require("../models/Transaction");
const { ACTIVE_BOOKING_STATUSES } = require("../models/Booking");
const cfg = require("../config/business");
const rulesLib = require("../config/serviceRules");
const { computeBookingMoney, settle } = require("../utils/bookingMoney");
const { generateBookingCode, generateBookingReference } = require("../utils/codes");
const { verifyTransaction } = require("./paystackService");
const { emitTo } = require("./orderEvents");

class BookingError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

// Stores open and close on local clock time. Nigeria is UTC+1 all year (no
// daylight saving), so a fixed offset is exact; override it for other places.
const tzOffsetMin = () => {
  const v = Number(process.env.BOOKING_TZ_OFFSET_MIN);
  return Number.isFinite(v) ? v : 60;
};
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DEFAULT_HOURS = { open: "08:00", close: "20:00" }; // a store that never set hours
const MAX_UPCOMING_PER_CUSTOMER_PER_STORE = 5;
const MAX_SLOTS_PER_DAY = 96;

const pad = (n) => String(n).padStart(2, "0");
const isDateStr = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
const toMinutes = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || "").trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h <= 24 && min < 60 ? h * 60 + min : null;
};

/** "2026-11-09" + minutes since local midnight -> a real instant. */
function localToDate(dateStr, minutes) {
  const [y, mo, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 1, d, 0, minutes) - tzOffsetMin() * 60000);
}

/** The store's local calendar date for an instant, as "YYYY-MM-DD". */
function localDateStr(date) {
  const shifted = new Date(date.getTime() + tzOffsetMin() * 60000);
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}

function weekdayOf(dateStr) {
  const [y, mo, d] = dateStr.split("-").map(Number);
  return DAY_NAMES[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()];
}

/** Opening window for a date as { open, close } minutes, or null when closed. */
function hoursFor(vendor, dateStr) {
  const list = vendor.openingHours || [];
  let entry = DEFAULT_HOURS;
  if (list.length) {
    entry = list.find((h) => h.day === weekdayOf(dateStr));
    if (!entry) return null; // hours are set, and this day isn't one of them
  }
  const open = toMinutes(entry.open);
  let close = toMinutes(entry.close);
  if (close === 0) close = 24 * 60; // "00:00" closing means midnight
  if (open == null || close == null || close <= open) return null;
  return { open, close };
}

function settingsOf(vendor) {
  const s = vendor.bookingSettings || {};
  return {
    slotIntervalMins: s.slotIntervalMins || 30,
    capacityPerSlot: s.capacityPerSlot || 1,
    minNoticeMins: s.minNoticeMins ?? 60,
    maxAdvanceDays: s.maxAdvanceDays || 30,
    autoConfirm: !!s.autoConfirm,
    maxPartySize: s.maxPartySize || 10,
  };
}

/**
 * Bookings that hold a slot right now: live ones, plus unpaid ones whose
 * payment window hasn't run out.
 */
const holdingFilter = (now = new Date()) => ({
  $or: [{ status: { $in: ACTIVE_BOOKING_STATUSES } }, { status: "awaiting_payment", holdExpiresAt: { $gt: now } }],
});

/** The bookings that hold a slot on a given local day (or spill into it). */
function activeBookingsOn(vendorId, dayStart, dayEnd, now = new Date()) {
  return Booking.find({
    vendor: vendorId,
    ...holdingFilter(now),
    startsAt: { $lt: dayEnd },
    endsAt: { $gt: dayStart },
  })
    .select("startsAt endsAt")
    .lean();
}

/**
 * Every start time a service could be booked at on `dateStr`, each marked
 * available or not. Pure with respect to `existing` and `now`, so it can be
 * tested without a clock or a database.
 */
function buildSlots({ vendor, service, dateStr, existing, now = new Date(), extraNoticeMins = 0 }) {
  const cfg = settingsOf(vendor);
  const hours = hoursFor(vendor, dateStr);
  if (!hours) return { slots: [], closed: true };

  const dur = service.durationMins;
  // A home visit can ask for more notice than an in-store booking.
  const earliest = now.getTime() + Math.max(cfg.minNoticeMins, extraNoticeMins) * 60000;
  const slots = [];

  for (let t = hours.open; t + dur <= hours.close && slots.length < MAX_SLOTS_PER_DAY; t += cfg.slotIntervalMins) {
    const start = localToDate(dateStr, t);
    const end = new Date(start.getTime() + dur * 60000);
    if (start.getTime() < earliest) continue; // too soon or already past
    const taken = existing.filter((b) => b.startsAt < end && b.endsAt > start).length;
    slots.push({
      startsAt: start.toISOString(),
      time: `${pad(Math.floor(t / 60))}:${pad(t % 60)}`,
      available: taken < cfg.capacityPerSlot,
      remaining: Math.max(0, cfg.capacityPerSlot - taken),
    });
  }
  return { slots, closed: false };
}

function assertDateInRange(vendor, dateStr, now = new Date()) {
  if (!isDateStr(dateStr)) throw new BookingError("Pick a valid date.");
  const cfg = settingsOf(vendor);
  const today = localDateStr(now);
  const last = localDateStr(new Date(now.getTime() + cfg.maxAdvanceDays * 86400000));
  if (dateStr < today) throw new BookingError("That date has already passed.");
  if (dateStr > last) throw new BookingError(`Bookings open up to ${cfg.maxAdvanceDays} days ahead.`);
}

async function getAvailability({ vendor, service, dateStr, now = new Date(), extraNoticeMins = 0 }) {
  assertDateInRange(vendor, dateStr, now);
  const dayStart = localToDate(dateStr, 0);
  const dayEnd = localToDate(dateStr, 24 * 60);
  const existing = await activeBookingsOn(vendor._id, dayStart, dayEnd, now);
  return buildSlots({ vendor, service, dateStr, existing, now, extraNoticeMins });
}

const clean = (v, max) => String(v ?? "").trim().slice(0, max);

// ---------------------------------------------------------------------------
// Rules, membership and pricing
// ---------------------------------------------------------------------------

/** The store's rules with every applicable section filled in (defaults where unset). */
async function loadRules(vendor) {
  const doc = await VendorRules.findOne({ vendor: vendor._id }).lean();
  try {
    return rulesLib.sanitizeRules(vendor.type, {}, doc || {});
  } catch {
    return rulesLib.sanitizeRules(vendor.type, {}, {}); // a stored combination that no longer validates
  }
}

/** The customer's current membership at this store, if any. */
function activeMembership(customerId, vendorId, now = new Date()) {
  return Membership.findOne({ customer: customerId, vendor: vendorId, status: "active", endsAt: { $gt: now } })
    .sort({ endsAt: -1 })
    .lean();
}

/** Monday 00:00 to next Monday 00:00 (store time) around a local date. */
function weekBounds(dateStr) {
  const [y, mo, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  const monday = new Date(dt.getTime() - ((dt.getUTCDay() + 6) % 7) * 86400000);
  const mStr = `${monday.getUTCFullYear()}-${pad(monday.getUTCMonth() + 1)}-${pad(monday.getUTCDate())}`;
  const from = localToDate(mStr, 0);
  return { from, to: new Date(from.getTime() + 7 * 86400000) };
}

/** What a booking costs, after fulfilment fee, member discount and the platform's cut. */
function priceBooking({ service, modeInfo, member }) {
  const m = computeBookingMoney({
    price: service.price,
    fulfilmentFee: modeInfo.fee || 0,
    discountPercent: member?.bookingDiscountPercent || 0,
  });
  // Old pay-at-the-store behaviour: nothing is charged or split online.
  if (!cfg.BOOKING_PAYMENT_REQUIRED) return { ...m, platformFee: 0, vendorEarning: 0, processingFee: 0, total: 0 };
  return m;
}

/**
 * Everything the booking form needs for one service: the ways it can be
 * received, membership status and the exact price, before the customer commits.
 */
async function buildQuote({ customer, vendor, service, mode, now = new Date() }) {
  if (vendor.offering === "products") throw new BookingError("This store doesn't take bookings.", 409);
  const rules = await loadRules(vendor);
  const modes = rulesLib.allowedModes(vendor.type, rules, service);
  const modeInfo = modes.find((m) => m.mode === (mode || modes[0].mode));
  if (!modeInfo) throw new BookingError("That option isn't offered for this service.");

  const member = customer ? await activeMembership(customer._id, vendor._id, now) : null;
  const membershipMode = rules.membership?.mode || "off";
  const money = priceBooking({ service, modeInfo, member });

  return {
    rules,
    modes,
    mode: modeInfo,
    money,
    paymentRequired: cfg.BOOKING_PAYMENT_REQUIRED && money.total > 0,
    membership: {
      mode: membershipMode,
      plans: (rules.membership?.plans || []).filter((p) => p.isActive),
      active: member
        ? { id: member._id, planName: member.planName, discountPercent: member.bookingDiscountPercent, endsAt: member.endsAt, maxBookingsPerWeek: member.maxBookingsPerWeek }
        : null,
    },
    _member: member,
  };
}

const publicQuote = ({ _member, ...rest }) => rest;

// ---------------------------------------------------------------------------
// Booking
// ---------------------------------------------------------------------------

/**
 * Books a slot. Re-checks everything the client was shown, because the page
 * may be minutes old, then settles any race for the last place in a slot.
 *
 * With online payment on (the default) the booking starts as `awaiting_payment`
 * and holds its slot for BOOKING_HOLD_MINS; confirmBookingPayment() moves it on.
 */
async function createBooking({ customer, vendor, service, startsAt, partySize, contactName, contactPhone, note, mode, address, agreedToHouseRules }) {
  if (vendor.offering === "products") throw new BookingError("This store doesn't take bookings.", 409);
  if (!service.isAvailable || service.soldOut) throw new BookingError("That service isn't available right now.", 409);

  const start = new Date(startsAt);
  if (Number.isNaN(start.getTime())) throw new BookingError("Pick a valid time.");
  const now = new Date();
  const dateStr = localDateStr(start);
  assertDateInRange(vendor, dateStr, now);

  const name = clean(contactName, 100);
  const phone = clean(contactPhone, 30);
  if (!name || !phone) throw new BookingError("Your name and phone number are required.");

  const settings = settingsOf(vendor);
  let size = 1;
  if (service.askPartySize) {
    size = Math.floor(Number(partySize));
    if (!Number.isFinite(size) || size < 1 || size > settings.maxPartySize) {
      throw new BookingError(`Party size must be between 1 and ${settings.maxPartySize}.`);
    }
  }

  // --- The store's rules ----------------------------------------------------
  const quote = await buildQuote({ customer, vendor, service, mode, now });
  const { rules, mode: modeInfo, money, _member: member } = quote;

  let fulfilmentAddress;
  if (modeInfo.needsAddress) {
    fulfilmentAddress = clean(address, 300);
    if (fulfilmentAddress.length < 8) throw new BookingError("Enter the full address for this visit or pickup.");
    const areas = (modeInfo.areas || []).filter(Boolean);
    if (areas.length && !areas.some((a) => fulfilmentAddress.toLowerCase().includes(a.toLowerCase()))) {
      throw new BookingError(`This store only serves: ${areas.join(", ")}.`);
    }
  }
  if (modeInfo.extraNoticeMins && start.getTime() < now.getTime() + modeInfo.extraNoticeMins * 60000) {
    throw new BookingError(`This option needs at least ${Math.ceil(modeInfo.extraNoticeMins / 60)} hour(s) notice. Pick a later time.`);
  }
  if (rules.house?.requireAgreement && !(agreedToHouseRules === true || agreedToHouseRules === "true")) {
    throw new BookingError("Please agree to the store's house rules to continue.");
  }
  if (rules.membership?.mode === "required" && !member) {
    throw new BookingError("This store takes members only. Join one of its plans first.", 403);
  }
  if (member?.maxBookingsPerWeek > 0) {
    const { from, to } = weekBounds(dateStr);
    const used = await Booking.countDocuments({
      customer: customer._id,
      vendor: vendor._id,
      "membership.membership": member._id,
      startsAt: { $gte: from, $lt: to },
      $or: [{ status: { $in: ["pending", "confirmed", "completed"] } }, { status: "awaiting_payment", holdExpiresAt: { $gt: now } }],
    });
    if (used >= member.maxBookingsPerWeek) {
      throw new BookingError(`Your ${member.planName} plan allows ${member.maxBookingsPerWeek} booking(s) a week. Try another week.`, 409);
    }
  }

  const upcoming = await Booking.countDocuments({
    customer: customer._id,
    vendor: vendor._id,
    ...holdingFilter(now),
    startsAt: { $gte: now },
  });
  if (upcoming >= MAX_UPCOMING_PER_CUSTOMER_PER_STORE) {
    throw new BookingError("You already have several upcoming bookings here. Please wait for those first.", 409);
  }

  const { slots, closed } = await getAvailability({ vendor, service, dateStr, now, extraNoticeMins: modeInfo.extraNoticeMins || 0 });
  if (closed) throw new BookingError("The store is closed that day.", 409);
  const slot = slots.find((s) => new Date(s.startsAt).getTime() === start.getTime());
  if (!slot) throw new BookingError("That time isn't offered. Pick one from the list.", 409);
  if (!slot.available) throw new BookingError("Sorry, that time was just taken. Pick another.", 409);

  const end = new Date(start.getTime() + service.durationMins * 60000);
  const needsPayment = cfg.BOOKING_PAYMENT_REQUIRED && money.total > 0;
  const status = needsPayment ? "awaiting_payment" : settings.autoConfirm ? "confirmed" : "pending";
  const policy = rules.policy || rulesLib.DEFAULTS.policy;

  let booking;
  for (let attempt = 0; attempt < 3 && !booking; attempt += 1) {
    try {
      booking = await Booking.create({
        bookingCode: generateBookingCode(),
        customer: customer._id,
        vendor: vendor._id,
        service: service._id,
        vendorName: vendor.businessName,
        serviceName: service.name,
        price: service.price,
        priceType: service.priceType,
        durationMins: service.durationMins,
        startsAt: start,
        endsAt: end,
        partySize: size,
        contactName: name,
        contactPhone: phone,
        note: clean(note, 300) || undefined,
        fulfilment: { mode: modeInfo.mode, address: fulfilmentAddress, fee: modeInfo.fee || 0 },
        membership: member ? { membership: member._id, planName: member.planName, discountPercent: member.bookingDiscountPercent } : undefined,
        terms: {
          freeCancelHoursBefore: policy.freeCancelHoursBefore,
          lateCancelFeePercent: policy.lateCancelFeePercent,
          noShowFeePercent: policy.noShowFeePercent,
          arrivalGraceMins: policy.arrivalGraceMins,
          agreedToHouseRules: !!rules.house?.requireAgreement,
        },
        money,
        payment: needsPayment
          ? { required: true, reference: generateBookingReference(), status: "pending" }
          : { required: false, status: "none" },
        holdExpiresAt: needsPayment ? new Date(now.getTime() + cfg.BOOKING_HOLD_MINS * 60000) : undefined,
        status,
        statusHistory: [{ status, by: status === "confirmed" ? "system" : "customer", changedAt: now }],
      });
    } catch (err) {
      if (err.code !== 11000) throw err; // a one-in-a-billion bookingCode clash: retry with a new code
    }
  }
  if (!booking) throw new BookingError("Could not create the booking. Please try again.", 500);

  // Two people may have taken the last place at the same moment. Our own row
  // is already saved, so if the slot is now over capacity (counting us) we
  // back out. Whoever saves last always sees the earlier booking, so a slot
  // can never end up double-booked. In the rare dead heat both back out and
  // both are asked to pick again, which is safer than keeping both.
  const holding = await Booking.countDocuments({
    vendor: vendor._id,
    ...holdingFilter(now),
    startsAt: { $lt: end },
    endsAt: { $gt: start },
  });
  if (holding > settings.capacityPerSlot) {
    await Booking.deleteOne({ _id: booking._id });
    throw new BookingError("Sorry, that time was just taken. Pick another.", 409);
  }

  // The store hears about it once it is paid (or straight away if nothing is owed).
  if (!needsPayment) emitTo(`vendor:${vendor._id}`, "booking:new", toVendorView(booking));
  return booking;
}

// ---------------------------------------------------------------------------
// Payment
// ---------------------------------------------------------------------------

/** What the client needs to open the payment window for an unpaid booking. */
function paymentInit(booking, customer) {
  if (booking.status !== "awaiting_payment" || booking.payment?.status !== "pending") return null;
  return {
    reference: booking.payment.reference,
    amountKobo: Math.round(booking.money.total * 100),
    email: customer?.email,
    expiresAt: booking.holdExpiresAt,
  };
}

async function recordPaymentTransaction(booking, now) {
  try {
    await Transaction.findOneAndUpdate(
      { reference: booking.payment.reference },
      {
        $set: {
          user: booking.customer,
          vendor: booking.vendor,
          vendorName: booking.vendorName,
          description: `Booking ${booking.bookingCode} · ${booking.serviceName}`,
          metadata: {
            bookingId: String(booking._id),
            base: booking.money.base,
            platformFee: booking.money.platformFee,
            vendorEarning: booking.money.vendorEarning,
            processingFee: booking.money.processingFee,
          },
        },
        $setOnInsert: {
          reference: booking.payment.reference,
          type: "booking_payment",
          amount: booking.money.total,
          currency: "NGN",
          method: "paystack",
          status: "success",
          confirmedAt: now,
        },
      },
      { upsert: true },
    );
  } catch (err) {
    console.error(`Could not record transaction for booking ${booking.bookingCode}:`, err.message);
  }
}

/**
 * Payment is confirmed (by the client's confirm call or by the Paystack
 * webhook, whichever arrives first; both are safe to run more than once).
 * `paid` is what Paystack says was charged.
 */
async function confirmBookingPayment(booking, paid) {
  if (booking.payment?.status === "paid") return booking; // already done
  if (booking.payment?.status !== "pending") return booking; // nothing is owed on this booking

  if (paid.status !== "success") throw new BookingError("Payment was not successful.", 402);
  if (paid.currency !== "NGN" || paid.amountKobo !== Math.round(booking.money.total * 100)) {
    console.error(`Booking ${booking.bookingCode}: paid ${paid.amountKobo} ${paid.currency}, expected ${Math.round(booking.money.total * 100)} kobo`);
    throw new BookingError("The amount paid does not match the booking total. Please contact support.", 400);
  }

  const now = new Date();
  // Only one caller gets past this: the other sees the payment already marked.
  const marked = await Booking.findOneAndUpdate(
    { _id: booking._id, "payment.status": "pending" },
    { $set: { "payment.status": "paid", "payment.paidAt": now } },
    { new: true },
  );
  if (!marked) return Booking.findById(booking._id);

  await recordPaymentTransaction(marked, now);
  const vendor = await Vendor.findById(marked.vendor);
  const settings = settingsOf(vendor || {});

  if (marked.status === "awaiting_payment" || marked.status === "expired") {
    // If the payment window had run out, make sure nobody else took the slot meanwhile.
    const stillHeld = marked.status === "awaiting_payment" && marked.holdExpiresAt && marked.holdExpiresAt > now;
    let slotFree = true;
    if (!stillHeld) {
      const others = await Booking.countDocuments({
        _id: { $ne: marked._id },
        vendor: marked.vendor,
        ...holdingFilter(now),
        startsAt: { $lt: marked.endsAt },
        endsAt: { $gt: marked.startsAt },
      });
      slotFree = others < settings.capacityPerSlot && marked.startsAt > now;
    }

    if (slotFree) {
      const next = settings.autoConfirm ? "confirmed" : "pending";
      marked.pushStatus(next, settings.autoConfirm ? "system" : "customer", "Payment received");
      marked.holdExpiresAt = undefined;
      await marked.save();
      emitTo(`vendor:${marked.vendor}`, "booking:new", toVendorView(marked));
    } else {
      marked.pushStatus("expired", "system", "Paid after the slot was released");
      applySettlement(marked, "refund");
      await marked.save();
    }
  } else {
    // Paid for a booking that was cancelled in the meantime: give it back.
    applySettlement(marked, "refund");
    await marked.save();
  }
  emitTo(`customer:${marked.customer}`, "booking:update", toCustomerView(marked));
  return marked;
}

/** The client's confirm call: ask Paystack directly, never trust the browser. */
async function confirmBookingWithPaystack(booking) {
  if (booking.payment?.status !== "pending") return booking;
  let verified;
  try {
    verified = await verifyTransaction(booking.payment.reference);
  } catch (err) {
    console.error("Paystack verification failed:", err.message);
    throw new BookingError("Could not verify the payment yet. Please try again in a moment.", 502);
  }
  if (["ongoing", "pending", "processing"].includes(verified.status)) {
    throw new BookingError("Your payment is still being processed. Please wait a moment.", 409);
  }
  return confirmBookingPayment(booking, verified);
}

// ---------------------------------------------------------------------------
// Settlement: who gets what when a booking ends
// ---------------------------------------------------------------------------

/**
 * Fixes the final split of a paid booking and, if the customer is owed money
 * back, flags it for finance. Does not save. A booking nobody paid for
 * settles to zero.
 */
function applySettlement(booking, outcome, retainPercent = 0) {
  const paid = booking.payment?.status === "paid";
  const s = paid
    ? settle({ base: booking.money.base, processingFee: booking.money.processingFee, outcome, retainPercent })
    : { retained: 0, platformFee: 0, vendorEarning: 0, refundDue: 0 };
  booking.settlement = { outcome, ...s, settledAt: new Date() };
  booking.refund = s.refundDue > 0 ? { status: "due", amount: s.refundDue } : { status: "none", amount: 0 };
  return s;
}

// What each side may do next, keyed by the booking's current status.
const VENDOR_TRANSITIONS = {
  pending: ["confirmed", "declined", "cancelled"],
  confirmed: ["completed", "no_show", "cancelled"],
};

async function vendorAdvance({ vendorId, bookingId, status, reason }) {
  if (!mongoose.isValidObjectId(bookingId)) throw new BookingError("Booking not found.", 404);
  const booking = await Booking.findOne({ _id: bookingId, vendor: vendorId });
  if (!booking) throw new BookingError("Booking not found.", 404);

  const allowed = VENDOR_TRANSITIONS[booking.status] || [];
  if (!allowed.includes(status)) {
    throw new BookingError(`A ${booking.status.replace("_", " ")} booking can't be marked ${String(status).replace("_", " ")}.`);
  }
  if (status === "no_show" && booking.startsAt.getTime() > Date.now()) {
    throw new BookingError("You can mark a no-show once the booking time has passed.");
  }

  booking.pushStatus(status, "vendor", clean(reason, 200) || undefined);
  if (["cancelled", "declined"].includes(status)) booking.cancelReason = clean(reason, 200) || "Cancelled by the store";

  if (status === "completed") applySettlement(booking, "completed");
  else if (status === "no_show") applySettlement(booking, "no_show", booking.terms?.noShowFeePercent ?? rulesLib.DEFAULTS.policy.noShowFeePercent);
  else if (status === "cancelled" || status === "declined") applySettlement(booking, "refund"); // the store's call: customer is made whole

  await booking.save();
  emitTo(`customer:${booking.customer}`, "booking:update", toCustomerView(booking));
  return booking;
}

async function customerCancel({ customerId, bookingId, reason }) {
  if (!mongoose.isValidObjectId(bookingId)) throw new BookingError("Booking not found.", 404);
  const booking = await Booking.findOne({ _id: bookingId, customer: customerId });
  if (!booking) throw new BookingError("Booking not found.", 404);
  if (![...ACTIVE_BOOKING_STATUSES, "awaiting_payment"].includes(booking.status)) {
    throw new BookingError("This booking can't be cancelled any more.");
  }
  if (booking.startsAt.getTime() <= Date.now()) throw new BookingError("This booking has already started.");

  const wasStatus = booking.status;
  booking.pushStatus("cancelled", "customer", clean(reason, 200) || undefined);
  booking.cancelReason = clean(reason, 200) || "Cancelled by the customer";

  if (wasStatus === "awaiting_payment") {
    booking.holdExpiresAt = undefined; // nothing was paid yet; the slot is released
  } else if (wasStatus === "pending") {
    applySettlement(booking, "refund"); // the store hasn't accepted yet: free to cancel
  } else {
    const { late, retainPercent } = rulesLib.cancellationOutcome(booking.terms, booking.startsAt);
    if (late && retainPercent > 0) applySettlement(booking, "late_cancel", retainPercent);
    else applySettlement(booking, "refund");
  }
  await booking.save();
  if (wasStatus !== "awaiting_payment") emitTo(`vendor:${booking.vendor}`, "booking:update", toVendorView(booking));
  return booking;
}

/**
 * Housekeeping, safe to run as often as you like:
 *  - unpaid bookings whose payment window ran out become `expired`
 *  - paid bookings the store never answered before the start time become
 *    `expired` and the customer is flagged for a full refund
 */
async function sweepBookings(now = new Date()) {
  const lapsed = await Booking.updateMany(
    { status: "awaiting_payment", "payment.status": "pending", holdExpiresAt: { $lte: now } },
    { $set: { status: "expired" }, $unset: { holdExpiresAt: "" }, $push: { statusHistory: { status: "expired", by: "system", note: "Not paid in time", changedAt: now } } },
  );

  const unanswered = await Booking.find({ status: "pending", "payment.status": { $in: ["paid", "none"] }, startsAt: { $lte: now } }).limit(100);
  for (const b of unanswered) {
    b.pushStatus("expired", "system", "The store did not reply in time");
    applySettlement(b, "refund");
    await b.save();
    emitTo(`customer:${b.customer}`, "booking:update", toCustomerView(b));
  }
  return { lapsed: lapsed.modifiedCount ?? 0, unanswered: unanswered.length };
}

/** Finance paid a refund out by hand (or via Paystack): record it. */
async function markRefunded({ bookingId, reference, note, adminId }) {
  if (!mongoose.isValidObjectId(bookingId)) throw new BookingError("Booking not found.", 404);
  const booking = await Booking.findById(bookingId);
  if (!booking) throw new BookingError("Booking not found.", 404);
  if (booking.refund?.status !== "due") throw new BookingError("No refund is due on this booking.", 409);
  const ref = clean(reference, 100);
  if (!ref) throw new BookingError("Add the refund reference first.");

  booking.refund.status = "refunded";
  booking.refund.reference = ref;
  booking.refund.note = clean(note, 300) || undefined;
  booking.refund.refundedAt = new Date();
  await booking.save();

  try {
    await Transaction.create({
      user: booking.customer,
      vendor: booking.vendor,
      vendorName: booking.vendorName,
      type: "refund",
      description: `Refund for booking ${booking.bookingCode}`,
      amount: booking.refund.amount,
      currency: "NGN",
      method: "bank_transfer",
      status: "success",
      reference: `EMXRF-${booking.bookingCode}-${Date.now()}`,
      confirmedBy: adminId || null,
      confirmedAt: new Date(),
      metadata: { bookingId: String(booking._id), paymentReference: ref },
    });
  } catch (err) {
    console.error(`Could not record refund transaction for ${booking.bookingCode}:`, err.message);
  }
  return booking;
}

// An unpaid booking whose payment window ran out reads as expired right away,
// without waiting for the housekeeping sweep.
const effectiveStatus = (b) =>
  b.status === "awaiting_payment" && b.holdExpiresAt && new Date(b.holdExpiresAt) <= new Date() ? "expired" : b.status;

const toCustomerView = (b) => ({
  _id: b._id,
  bookingCode: b.bookingCode,
  vendor: b.vendor,
  vendorName: b.vendorName,
  service: b.service,
  serviceName: b.serviceName,
  price: b.price,
  priceType: b.priceType,
  durationMins: b.durationMins,
  startsAt: b.startsAt,
  endsAt: b.endsAt,
  partySize: b.partySize,
  note: b.note,
  status: effectiveStatus(b),
  cancelReason: b.cancelReason,
  createdAt: b.createdAt,
  fulfilment: b.fulfilment ? { mode: b.fulfilment.mode, address: b.fulfilment.address, fee: b.fulfilment.fee } : undefined,
  membership: b.membership?.planName ? { planName: b.membership.planName, discountPercent: b.membership.discountPercent } : undefined,
  terms: b.terms
    ? { freeCancelHoursBefore: b.terms.freeCancelHoursBefore, lateCancelFeePercent: b.terms.lateCancelFeePercent, noShowFeePercent: b.terms.noShowFeePercent, arrivalGraceMins: b.terms.arrivalGraceMins }
    : undefined,
  money: b.money
    ? { servicePrice: b.money.servicePrice, discount: b.money.discount, fulfilmentFee: b.money.fulfilmentFee, processingFee: b.money.processingFee, total: b.money.total }
    : undefined,
  payment: { required: !!b.payment?.required, status: b.payment?.status || "none", paidAt: b.payment?.paidAt },
  holdExpiresAt: effectiveStatus(b) === "awaiting_payment" ? b.holdExpiresAt : undefined,
  refund: b.refund && b.refund.status !== "none" ? { status: b.refund.status, amount: b.refund.amount, refundedAt: b.refund.refundedAt } : undefined,
});

// The store also sees who the customer is, and its own side of the money.
const toVendorView = (b) => ({
  ...toCustomerView(b),
  contactName: b.contactName,
  contactPhone: b.contactPhone,
  earnings: b.money
    ? {
        base: b.money.base,
        platformFee: b.settlement?.settledAt ? b.settlement.platformFee : b.money.platformFee,
        vendorEarning: b.settlement?.settledAt ? b.settlement.vendorEarning : b.money.vendorEarning,
        settled: !!b.settlement?.settledAt,
        outcome: b.settlement?.outcome,
      }
    : undefined,
});

module.exports = {
  BookingError,
  VENDOR_TRANSITIONS,
  holdingFilter,
  loadRules,
  buildQuote,
  publicQuote,
  priceBooking,
  weekBounds,
  paymentInit,
  confirmBookingPayment,
  confirmBookingWithPaystack,
  applySettlement,
  sweepBookings,
  markRefunded,
  // exported for tests
  buildSlots,
  hoursFor,
  localToDate,
  localDateStr,
  settingsOf,
  getAvailability,
  createBooking,
  vendorAdvance,
  customerCancel,
  toCustomerView,
  toVendorView,
};
