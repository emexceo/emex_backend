// Vendor RULES: how a service store works (as opposed to SERVICES, which is
// what it offers). Rules are saved once per store and apply to every booking.
//
// Which sections a store sees depends on its business type:
//   policy       cancellation, late cancel / no-show fees, arrival grace   (all)
//   membership   plans, members-only or member discounts                   (gym, salon/spa)
//   homeService  the store can come to the customer                        (salon/barber, beauty/hair, tailoring, repairs)
//   fulfilment   laundry: customer drops off or the store picks up         (laundry)
//   house        house rules the customer agrees to                        (all)
//
// This file is pure (no database) so the same checks can be tested directly.
const crypto = require("crypto");

const MODULES = ["policy", "membership", "homeService", "fulfilment", "house"];

// business type (config/vendorCategories.js) -> rule sections that apply
const MODULES_BY_TYPE = {
  gym: ["policy", "membership", "house"],
  salon: ["policy", "membership", "homeService", "house"],
  beauty: ["policy", "homeService", "house"],
  fashion: ["policy", "homeService", "house"], // tailoring, fittings
  laundry: ["policy", "fulfilment", "house"],
  electronics: ["policy", "homeService", "house"], // on-site repairs
  restaurant: ["policy", "house"],
  pharmacy: ["policy", "house"],
  "local spot": ["policy", "house"],
  mall: ["policy", "house"],
};
const DEFAULT_MODULES = ["policy", "house"];

const modulesFor = (type) => MODULES_BY_TYPE[type] || DEFAULT_MODULES;

const MODES = ["in_store", "home_visit", "pickup", "drop_off"];
const MODE_LABELS = {
  in_store: "At the store",
  home_visit: "Come to my location",
  pickup: "Pick up from me",
  drop_off: "I'll drop it off",
};

const LIMITS = { plans: 6, houseRules: 12, areas: 12, textLen: 140, areaLen: 60, planNameLen: 60, planDescLen: 200 };

const DEFAULTS = {
  policy: { freeCancelHoursBefore: 4, lateCancelFeePercent: 50, noShowFeePercent: 100, arrivalGraceMins: 15 },
  membership: { mode: "off", plans: [] },
  homeService: { enabled: false, only: false, feeNgn: 0, radiusKm: 0, areas: [], extraNoticeMins: 0 },
  fulfilment: { dropOff: { enabled: true }, pickup: { enabled: false, feeNgn: 0, radiusKm: 0, areas: [] }, turnaroundHours: 48 },
  house: { rules: [], requireAgreement: false },
};

const clone = (o) => JSON.parse(JSON.stringify(o));
const defaultRules = () => clone(DEFAULTS);

const int = (v, min, max, fallback) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const bool = (v, fallback) => (v === undefined ? fallback : v === true || v === "true");
const text = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const list = (v, max, len) => {
  if (!Array.isArray(v)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of v) {
    const t = text(raw, len);
    const k = t.toLowerCase();
    if (!t || seen.has(k)) continue;
    seen.add(k);
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
};

class RulesError extends Error {}
const fail = (msg) => {
  throw new RulesError(msg);
};

function cleanPlans(input, current = []) {
  if (!Array.isArray(input)) return current;
  if (input.length > LIMITS.plans) fail(`You can offer up to ${LIMITS.plans} membership plans.`);
  const ids = new Set();
  return input.map((p, i) => {
    const name = text(p?.name, LIMITS.planNameLen);
    if (!name) fail(`Give membership plan ${i + 1} a name.`);
    const priceNgn = Math.round(Number(p?.priceNgn));
    if (!Number.isFinite(priceNgn) || priceNgn < 0) fail(`Enter a valid price for “${name}”.`);
    const durationDays = int(p?.durationDays, 1, 366, 30);
    let id = text(p?.id, 40);
    if (!id || ids.has(id)) id = `pl_${crypto.randomBytes(5).toString("hex")}`;
    ids.add(id);
    return {
      id,
      name,
      description: text(p?.description, LIMITS.planDescLen),
      priceNgn,
      durationDays,
      bookingDiscountPercent: int(p?.bookingDiscountPercent, 0, 100, 0),
      maxBookingsPerWeek: int(p?.maxBookingsPerWeek, 0, 50, 0), // 0 = unlimited
      isActive: bool(p?.isActive, true),
    };
  });
}

/**
 * Cleans `input` for a store of `type`. Sections that don't apply to the type
 * are dropped; missing fields keep `current` (or the defaults). Throws a
 * RulesError with a message that is safe to show the vendor.
 */
function sanitizeRules(type, input = {}, current = {}) {
  const applies = modulesFor(type);
  const base = { ...defaultRules(), ...(current || {}) };
  const out = {};

  if (applies.includes("policy")) {
    const c = { ...DEFAULTS.policy, ...(base.policy || {}) };
    const p = input.policy || {};
    out.policy = {
      freeCancelHoursBefore: int(p.freeCancelHoursBefore, 0, 14 * 24, c.freeCancelHoursBefore),
      lateCancelFeePercent: int(p.lateCancelFeePercent, 0, 100, c.lateCancelFeePercent),
      noShowFeePercent: int(p.noShowFeePercent, 0, 100, c.noShowFeePercent),
      arrivalGraceMins: int(p.arrivalGraceMins, 0, 120, c.arrivalGraceMins),
    };
  }

  if (applies.includes("membership")) {
    const c = { ...DEFAULTS.membership, ...(base.membership || {}) };
    const m = input.membership || {};
    const mode = m.mode === undefined ? c.mode : m.mode;
    if (!["off", "optional", "required"].includes(mode)) fail("Membership must be off, optional or required.");
    const plans = cleanPlans(m.plans, c.plans);
    if (mode !== "off" && !plans.some((p) => p.isActive)) fail("Add at least one active membership plan, or turn membership off.");
    out.membership = { mode, plans };
  }

  if (applies.includes("homeService")) {
    const c = { ...DEFAULTS.homeService, ...(base.homeService || {}) };
    const h = input.homeService || {};
    const enabled = bool(h.enabled, c.enabled);
    out.homeService = {
      enabled,
      only: enabled && bool(h.only, c.only), // visits only: no in-store bookings
      feeNgn: int(h.feeNgn, 0, 1_000_000, c.feeNgn),
      radiusKm: int(h.radiusKm, 0, 200, c.radiusKm),
      areas: h.areas === undefined ? c.areas : list(h.areas, LIMITS.areas, LIMITS.areaLen),
      extraNoticeMins: int(h.extraNoticeMins, 0, 7 * 24 * 60, c.extraNoticeMins),
    };
  }

  if (applies.includes("fulfilment")) {
    const c = { ...DEFAULTS.fulfilment, ...(base.fulfilment || {}) };
    const f = input.fulfilment || {};
    const dropOff = { enabled: bool(f.dropOff?.enabled, c.dropOff?.enabled ?? true) };
    const cp = c.pickup || DEFAULTS.fulfilment.pickup;
    const pickup = {
      enabled: bool(f.pickup?.enabled, cp.enabled),
      feeNgn: int(f.pickup?.feeNgn, 0, 1_000_000, cp.feeNgn),
      radiusKm: int(f.pickup?.radiusKm, 0, 200, cp.radiusKm),
      areas: f.pickup?.areas === undefined ? cp.areas || [] : list(f.pickup.areas, LIMITS.areas, LIMITS.areaLen),
    };
    if (!dropOff.enabled && !pickup.enabled) fail("Allow at least one way to get items to you: customer drop-off or your pickup.");
    out.fulfilment = { dropOff, pickup, turnaroundHours: int(f.turnaroundHours, 1, 24 * 30, c.turnaroundHours) };
  }

  if (applies.includes("house")) {
    const c = { ...DEFAULTS.house, ...(base.house || {}) };
    const h = input.house || {};
    out.house = {
      rules: h.rules === undefined ? c.rules : list(h.rules, LIMITS.houseRules, LIMITS.textLen),
      requireAgreement: bool(h.requireAgreement, c.requireAgreement),
    };
  }
  return out;
}

/**
 * The ways a customer can receive this service, with what each costs.
 * `rules` is the stored rules (missing sections read as defaults).
 * Pass `service` to respect a per-service "can't come to you" switch.
 */
function allowedModes(type, rules = {}, service = null) {
  const applies = modulesFor(type);
  const modes = [];

  if (applies.includes("fulfilment")) {
    const f = { ...DEFAULTS.fulfilment, ...(rules.fulfilment || {}) };
    if (f.dropOff?.enabled !== false) modes.push({ mode: "drop_off", label: MODE_LABELS.drop_off, fee: 0 });
    if (f.pickup?.enabled) {
      modes.push({ mode: "pickup", label: MODE_LABELS.pickup, fee: f.pickup.feeNgn || 0, needsAddress: true, radiusKm: f.pickup.radiusKm || 0, areas: f.pickup.areas || [] });
    }
    if (!modes.length) modes.push({ mode: "drop_off", label: MODE_LABELS.drop_off, fee: 0 });
    return modes;
  }

  const h = applies.includes("homeService") ? { ...DEFAULTS.homeService, ...(rules.homeService || {}) } : null;
  const homeOk = h?.enabled && service?.homeEligible !== false;
  if (!(homeOk && h.only)) modes.push({ mode: "in_store", label: MODE_LABELS.in_store, fee: 0 });
  if (homeOk) {
    modes.push({ mode: "home_visit", label: MODE_LABELS.home_visit, fee: h.feeNgn || 0, needsAddress: true, radiusKm: h.radiusKm || 0, areas: h.areas || [], extraNoticeMins: h.extraNoticeMins || 0 });
  }
  if (!modes.length) modes.push({ mode: "in_store", label: MODE_LABELS.in_store, fee: 0 });
  return modes;
}

/** Hours until `startsAt`, so the cancellation rule can be applied. */
function cancellationOutcome(policy, startsAt, now = new Date()) {
  const p = { ...DEFAULTS.policy, ...(policy || {}) };
  const hoursLeft = (new Date(startsAt).getTime() - now.getTime()) / 3600000;
  const late = hoursLeft < p.freeCancelHoursBefore;
  return { late, retainPercent: late ? p.lateCancelFeePercent : 0, hoursLeft };
}

/** The member's plan that applies at a vendor, if any (active, unexpired). */
const activePlan = (rules, planId) => (rules?.membership?.plans || []).find((p) => p.id === planId) || null;

const publicMeta = () => ({ modules: MODULES, modulesByType: MODULES_BY_TYPE, modeLabels: MODE_LABELS, limits: LIMITS, defaults: DEFAULTS });

module.exports = {
  MODULES,
  MODES,
  MODE_LABELS,
  LIMITS,
  DEFAULTS,
  RulesError,
  modulesFor,
  defaultRules,
  sanitizeRules,
  allowedModes,
  cancellationOutcome,
  activePlan,
  publicMeta,
};
