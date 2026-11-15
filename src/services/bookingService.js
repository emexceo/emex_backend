const mongoose = require("mongoose");
const Booking = require("../models/Booking");
const Service = require("../models/Service");
const { ACTIVE_BOOKING_STATUSES } = require("../models/Booking");
const { generateBookingCode } = require("../utils/codes");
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

/** The bookings that hold a slot on a given local day (or spill into it). */
function activeBookingsOn(vendorId, dayStart, dayEnd) {
  return Booking.find({
    vendor: vendorId,
    status: { $in: ACTIVE_BOOKING_STATUSES },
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
function buildSlots({ vendor, service, dateStr, existing, now = new Date() }) {
  const cfg = settingsOf(vendor);
  const hours = hoursFor(vendor, dateStr);
  if (!hours) return { slots: [], closed: true };

  const dur = service.durationMins;
  const earliest = now.getTime() + cfg.minNoticeMins * 60000;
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

async function getAvailability({ vendor, service, dateStr, now = new Date() }) {
  assertDateInRange(vendor, dateStr, now);
  const dayStart = localToDate(dateStr, 0);
  const dayEnd = localToDate(dateStr, 24 * 60);
  const existing = await activeBookingsOn(vendor._id, dayStart, dayEnd);
  return buildSlots({ vendor, service, dateStr, existing, now });
}

const clean = (v, max) => String(v ?? "").trim().slice(0, max);

/**
 * Books a slot. Re-checks everything the client was shown, because the page
 * may be minutes old, then settles any race for the last place in a slot.
 */
async function createBooking({ customer, vendor, service, startsAt, partySize, contactName, contactPhone, note }) {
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

  const cfg = settingsOf(vendor);
  let size = 1;
  if (service.askPartySize) {
    size = Math.floor(Number(partySize));
    if (!Number.isFinite(size) || size < 1 || size > cfg.maxPartySize) {
      throw new BookingError(`Party size must be between 1 and ${cfg.maxPartySize}.`);
    }
  }

  const upcoming = await Booking.countDocuments({
    customer: customer._id,
    vendor: vendor._id,
    status: { $in: ACTIVE_BOOKING_STATUSES },
    startsAt: { $gte: now },
  });
  if (upcoming >= MAX_UPCOMING_PER_CUSTOMER_PER_STORE) {
    throw new BookingError("You already have several upcoming bookings here. Please wait for those first.", 409);
  }

  const { slots, closed } = await getAvailability({ vendor, service, dateStr, now });
  if (closed) throw new BookingError("The store is closed that day.", 409);
  const slot = slots.find((s) => new Date(s.startsAt).getTime() === start.getTime());
  if (!slot) throw new BookingError("That time isn't offered. Pick one from the list.", 409);
  if (!slot.available) throw new BookingError("Sorry, that time was just taken. Pick another.", 409);

  const end = new Date(start.getTime() + service.durationMins * 60000);
  const status = cfg.autoConfirm ? "confirmed" : "pending";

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
        status,
        statusHistory: [{ status, by: cfg.autoConfirm ? "system" : "customer", changedAt: now }],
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
    status: { $in: ACTIVE_BOOKING_STATUSES },
    startsAt: { $lt: end },
    endsAt: { $gt: start },
  });
  if (holding > cfg.capacityPerSlot) {
    await Booking.deleteOne({ _id: booking._id });
    throw new BookingError("Sorry, that time was just taken. Pick another.", 409);
  }

  emitTo(`vendor:${vendor._id}`, "booking:new", toVendorView(booking));
  return booking;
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
  await booking.save();
  emitTo(`customer:${booking.customer}`, "booking:update", toCustomerView(booking));
  return booking;
}

async function customerCancel({ customerId, bookingId, reason }) {
  if (!mongoose.isValidObjectId(bookingId)) throw new BookingError("Booking not found.", 404);
  const booking = await Booking.findOne({ _id: bookingId, customer: customerId });
  if (!booking) throw new BookingError("Booking not found.", 404);
  if (!ACTIVE_BOOKING_STATUSES.includes(booking.status)) {
    throw new BookingError("This booking can't be cancelled any more.");
  }
  if (booking.startsAt.getTime() <= Date.now()) throw new BookingError("This booking has already started.");

  booking.pushStatus("cancelled", "customer", clean(reason, 200) || undefined);
  booking.cancelReason = clean(reason, 200) || "Cancelled by the customer";
  await booking.save();
  emitTo(`vendor:${booking.vendor}`, "booking:update", toVendorView(booking));
  return booking;
}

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
  status: b.status,
  cancelReason: b.cancelReason,
  createdAt: b.createdAt,
});

const toVendorView = (b) => ({
  ...toCustomerView(b),
  contactName: b.contactName,
  contactPhone: b.contactPhone,
});

module.exports = {
  BookingError,
  VENDOR_TRANSITIONS,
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
