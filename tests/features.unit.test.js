// Database-free checks for the new features: shared vendor categories, the
// booking slot engine, the password-reset token and request validation.
const request = require("supertest");
const mongoose = require("mongoose");

mongoose.set("bufferCommands", false);

const cats = require("../src/config/vendorCategories");
const { buildSlots, hoursFor, localToDate, localDateStr } = require("../src/services/bookingService");
const User = require("../src/models/User");
const Vendor = require("../src/models/Vendor");
const { passwordResetEmail } = require("../src/utils/emailTemplates");
const { toPublicView } = require("../src/services/waybillService");
const app = require("../src/app");

describe("vendor categories (single source of truth)", () => {
  test("every category has a valid default offering that it allows", () => {
    for (const c of cats.VENDOR_CATEGORIES) {
      expect(cats.OFFERING_VALUES).toContain(c.defaultOffering);
      expect(c.offerings).toContain(c.defaultOffering);
    }
  });

  test("Vendor.type enum is exactly the shared list", () => {
    expect(Vendor.schema.path("type").enumValues).toEqual(cats.VENDOR_TYPES);
    expect(Vendor.schema.path("offering").enumValues).toEqual(cats.OFFERING_VALUES);
  });

  test("the old four types still work, so existing vendors keep loading", () => {
    ["restaurant", "grocery", "local spot", "mall"].forEach((t) => expect(cats.VENDOR_TYPES).toContain(t));
  });

  test("resolveBusiness defaults the offering from the type", () => {
    expect(cats.resolveBusiness("salon")).toEqual({ type: "salon", offering: "services" });
    expect(cats.resolveBusiness("restaurant")).toEqual({ type: "restaurant", offering: "products" });
    expect(cats.resolveBusiness("beauty", "both")).toEqual({ type: "beauty", offering: "both" });
  });

  test("resolveBusiness rejects unknown types and impossible combinations", () => {
    expect(() => cats.resolveBusiness("spaceship")).toThrow(/valid business type/);
    expect(() => cats.resolveBusiness("restaurant", "banana")).toThrow(/products, offer services/);
    expect(() => cats.resolveBusiness("repairs", "products")).toThrow(/can't be set/);
    expect(() => cats.resolveBusiness("grocery", "services")).toThrow(/can't be set/);
  });

  test("cleanTags trims, de-duplicates, caps and ignores junk", () => {
    expect(cats.cleanTags([" Jollof ", "jollof", "", null, "Grills"])).toEqual(["Jollof", "Grills"]);
    expect(cats.cleanTags("nope")).toEqual([]);
    expect(cats.cleanTags(Array.from({ length: 20 }, (_, i) => `t${i}`))).toHaveLength(cats.MAX_TAGS);
    expect(cats.cleanTags(["x".repeat(100)])[0]).toHaveLength(40);
  });

  test("GET /api/vendors/meta serves the same list", async () => {
    const res = await request(app).get("/api/vendors/meta");
    expect(res.status).toBe(200);
    expect(res.body.data.categories.map((c) => c.value)).toEqual(cats.VENDOR_TYPES);
    expect(res.body.data.offerings.map((o) => o.value)).toEqual(cats.OFFERING_VALUES);
  });

  test("the vendor filter rejects an unknown type and offering before touching the database", async () => {
    expect((await request(app).get("/api/vendors?type=nope")).status).toBe(400);
    expect((await request(app).get("/api/vendors?offering=nope")).status).toBe(400);
  });

  test("registering a vendor with a bad category is a 400 and creates nothing", async () => {
    const base = { name: "A B", email: "v@example.com", phone: "08011112222", password: "password123", role: "vendor", businessName: "X" };
    const bad = await request(app).post("/api/auth/register").send({ ...base, businessType: "spaceship" });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toMatch(/valid business type/);
    const mismatch = await request(app).post("/api/auth/register").send({ ...base, businessType: "repairs", offering: "products" });
    expect(mismatch.status).toBe(400);
    const missing = await request(app).post("/api/auth/register").send({ ...base, businessType: undefined });
    expect(missing.status).toBe(400);
  });
});

describe("forgot / reset password", () => {
  test("the emailed token is random, only its hash is stored, and it expires in an hour", () => {
    const user = new User({ name: "A", email: "a@b.co", phone: "1", password: "password123" });
    const a = user.generateResetToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(user.resetPasswordToken).not.toBe(a);
    expect(user.resetPasswordToken).toMatch(/^[0-9a-f]{64}$/);
    const ttl = user.resetPasswordExpire.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(59 * 60 * 1000);
    expect(ttl).toBeLessThanOrEqual(60 * 60 * 1000);
    expect(user.generateResetToken()).not.toBe(a);
  });

  test("token fields are never selected by default", () => {
    expect(User.schema.path("resetPasswordToken").options.select).toBe(false);
    expect(User.schema.path("resetPasswordExpire").options.select).toBe(false);
  });

  test("the reset email carries the link and escapes the name", () => {
    const html = passwordResetEmail({ name: "<script>x</script> Ada", resetUrl: "https://app.test/reset-password/abc" });
    expect(html).toContain("https://app.test/reset-password/abc");
    expect(html).not.toContain("<script>");
  });

  test("a too-short new password is rejected before any lookup", async () => {
    const res = await request(app).post("/api/auth/reset-password/sometoken").send({ password: "short" });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/8 and 128/);
  });

  test("forgot-password answers the same generic way for a malformed email", async () => {
    const res = await request(app).post("/api/auth/forgot-password").send({ email: "not-an-email" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toMatch(/If an account exists/);
  });
});

describe("booking slot engine", () => {
  // Monday 9 Nov 2026, store local time (UTC+1).
  const MON = "2026-11-09";
  const longAgo = new Date("2026-11-01T00:00:00Z");
  const vendor = (extra = {}) => ({
    openingHours: [{ day: "Mon", open: "09:00", close: "12:00" }],
    bookingSettings: { slotIntervalMins: 30, capacityPerSlot: 1, minNoticeMins: 60, maxAdvanceDays: 30 },
    ...extra,
  });
  const service = { durationMins: 60 };

  test("local time converts to the right instant (UTC+1)", () => {
    expect(localToDate(MON, 9 * 60).toISOString()).toBe("2026-11-09T08:00:00.000Z");
    expect(localDateStr(new Date("2026-11-09T23:30:00Z"))).toBe("2026-11-10"); // 00:30 local next day
  });

  test("offers slots that fit before closing", () => {
    const { slots } = buildSlots({ vendor: vendor(), service, dateStr: MON, existing: [], now: longAgo });
    expect(slots.map((s) => s.time)).toEqual(["09:00", "09:30", "10:00", "10:30", "11:00"]); // 11:30 would end after 12:00
    expect(slots.every((s) => s.available)).toBe(true);
  });

  test("a booking blocks every overlapping slot at capacity 1", () => {
    const existing = [{ startsAt: localToDate(MON, 10 * 60), endsAt: localToDate(MON, 11 * 60) }];
    const { slots } = buildSlots({ vendor: vendor(), service, dateStr: MON, existing, now: longAgo });
    const free = slots.filter((s) => s.available).map((s) => s.time);
    expect(free).toEqual(["09:00", "11:00"]); // 09:30 and 10:30 overlap 10:00-11:00 with a 60 min service
  });

  test("capacity above 1 allows parallel bookings until it is full", () => {
    const v = vendor({ bookingSettings: { slotIntervalMins: 30, capacityPerSlot: 2, minNoticeMins: 0, maxAdvanceDays: 30 } });
    const one = [{ startsAt: localToDate(MON, 9 * 60), endsAt: localToDate(MON, 10 * 60) }];
    const two = [...one, { startsAt: localToDate(MON, 9 * 60), endsAt: localToDate(MON, 10 * 60) }];
    expect(buildSlots({ vendor: v, service, dateStr: MON, existing: one, now: longAgo }).slots[0]).toMatchObject({ available: true, remaining: 1 });
    expect(buildSlots({ vendor: v, service, dateStr: MON, existing: two, now: longAgo }).slots[0]).toMatchObject({ available: false, remaining: 0 });
  });

  test("minimum notice hides slots that are too soon", () => {
    const now = new Date(localToDate(MON, 9 * 60 + 15)); // 09:15 local
    const { slots } = buildSlots({ vendor: vendor(), service, dateStr: MON, existing: [], now });
    expect(slots[0].time).toBe("10:30"); // 09:15 + 60 min notice = 10:15, first slot on/after is 10:30
  });

  test("days the store has no hours for are closed", () => {
    expect(hoursFor(vendor(), "2026-11-10")).toBeNull(); // Tuesday
    expect(buildSlots({ vendor: vendor(), service, dateStr: "2026-11-10", existing: [], now: longAgo }).closed).toBe(true);
  });

  test("a store that never set hours defaults to 08:00-20:00", () => {
    expect(hoursFor({ openingHours: [] }, MON)).toEqual({ open: 480, close: 1200 });
  });

  test("closing at 00:00 means midnight", () => {
    expect(hoursFor({ openingHours: [{ day: "Mon", open: "18:00", close: "00:00" }] }, MON)).toEqual({ open: 1080, close: 1440 });
  });
});

describe("waybill public view", () => {
  test("an unclaimed open waybill reads as searching for a rider and has no rider data", () => {
    const view = toPublicView(
      { waybillId: "WB-1", status: "created", dispatch: "open", rider: null, package: {}, pickup: {}, dropoff: {}, statusHistory: [], payment: { status: "paid" } },
      null,
    );
    expect(view.searchingForRider).toBe(true);
    expect(view.dispatch).toBe("open");
    expect(view.rider).toBeNull();
  });
});

describe("new routes are protected", () => {
  const routes = [
    ["post", "/api/bookings"],
    ["get", "/api/bookings/mine"],
    ["get", "/api/bookings/vendor"],
    ["get", "/api/bookings/vendor/summary"],
    ["patch", "/api/bookings/507f1f77bcf86cd799439011/status"],
    ["patch", "/api/bookings/507f1f77bcf86cd799439011/cancel"],
    ["post", "/api/services"],
    ["get", "/api/services/mine"],
    ["get", "/api/riders/me/waybills/open"],
    ["post", "/api/riders/me/waybills/WB-XXXX/claim"],
  ];
  test.each(routes)("%s %s -> 401 without a token", async (method, path) => {
    expect((await request(app)[method](path)).status).toBe(401);
  });
});
