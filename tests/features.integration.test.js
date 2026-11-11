// Full-stack tests for: forgot/reset password, vendor categories, services &
// bookings, and rider-less ("open") waybills. Needs MongoDB, like integration.test.js
// (in-memory by default; set MONGO_URI_TEST to use your own; SKIP_DB_TESTS=true skips).
const request = require("supertest");

jest.mock("../src/utils/sendEmail", () => jest.fn().mockResolvedValue({}));
jest.mock("../src/services/paystackService", () => ({
  verifyTransaction: jest.fn(),
  isValidWebhookSignature: jest.requireActual("../src/services/paystackService").isValidWebhookSignature,
  listBanks: jest.fn().mockResolvedValue([]),
  resolveAccount: jest.fn(),
  createTransferRecipient: jest.fn(),
  initiateTransfer: jest.fn(),
}));
jest.mock("../src/utils/geo", () => ({
  ...jest.requireActual("../src/utils/geo"),
  getRoadDistanceKm: jest.fn().mockResolvedValue({ distanceKm: 6, durationMin: 12, isRoadDistance: true }),
}));

const db = require("./helpers/db");
const { makeUser, makeRider } = require("./helpers/factory");
const sendEmail = require("../src/utils/sendEmail");
const paystack = require("../src/services/paystackService");
const app = require("../src/app");
const User = require("../src/models/User");
const Vendor = require("../src/models/Vendor");
const Service = require("../src/models/Service");
const Booking = require("../src/models/Booking");
const Waybill = require("../src/models/Waybill");
const MenuItem = require("../src/models/MenuItem");
const { localDateStr, localToDate } = require("../src/services/bookingService");
const { expireUnclaimedWaybills } = require("../src/services/waybillService");

const describeDb = db.dbTestsEnabled ? describe : describe.skip;
const auth = (token) => ({ Authorization: `Bearer ${token}` });

describeDb("new features", () => {
  beforeAll(db.connect, 120000);
  afterAll(db.disconnect);
  beforeEach(async () => {
    await db.clear();
    jest.clearAllMocks();
  });

  // --------------------------------------------------------- forgot password
  describe("forgot / reset password", () => {
    const register = (email) =>
      request(app).post("/api/auth/register").send({ name: "Ada Obi", email, phone: "08011112222", password: "oldpassword1" });

    const tokenFromEmail = () => {
      const html = sendEmail.mock.calls.at(-1)[0].html;
      return /reset-password\/([0-9a-f]{64})/.exec(html)[1];
    };

    test("full round trip: request, reset, old password dead, new one works, token single-use", async () => {
      await register("ada@example.com");
      sendEmail.mockClear();

      const req = await request(app).post("/api/auth/forgot-password").send({ email: "ADA@example.com" });
      expect(req.status).toBe(200);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      const token = tokenFromEmail();

      expect((await request(app).get(`/api/auth/reset-password/${token}`)).status).toBe(200);

      const reset = await request(app).post(`/api/auth/reset-password/${token}`).send({ password: "brandnewpass1" });
      expect(reset.status).toBe(200);

      expect((await request(app).post("/api/auth/login").send({ email: "ada@example.com", password: "oldpassword1" })).status).toBe(401);
      expect((await request(app).post("/api/auth/login").send({ email: "ada@example.com", password: "brandnewpass1" })).status).toBe(200);

      // The same link can't be used twice.
      expect((await request(app).post(`/api/auth/reset-password/${token}`).send({ password: "another-pass-9" })).status).toBe(400);
      expect((await request(app).get(`/api/auth/reset-password/${token}`)).status).toBe(400);
    });

    test("an unknown email gets the same answer and no email is sent", async () => {
      const res = await request(app).post("/api/auth/forgot-password").send({ email: "nobody@example.com" });
      expect(res.status).toBe(200);
      expect(res.body.message).toMatch(/If an account exists/);
      expect(sendEmail).not.toHaveBeenCalled();
    });

    test("an expired token is refused", async () => {
      await register("late@example.com");
      await request(app).post("/api/auth/forgot-password").send({ email: "late@example.com" });
      const token = tokenFromEmail();
      await User.updateOne({ email: "late@example.com" }, { resetPasswordExpire: new Date(Date.now() - 1000) });
      expect((await request(app).post(`/api/auth/reset-password/${token}`).send({ password: "brandnewpass1" })).status).toBe(400);
    });

    test("a deactivated account is not emailed", async () => {
      await register("off@example.com");
      await User.updateOne({ email: "off@example.com" }, { isActive: false });
      sendEmail.mockClear();
      await request(app).post("/api/auth/forgot-password").send({ email: "off@example.com" });
      expect(sendEmail).not.toHaveBeenCalled();
    });

    test("a new request replaces the earlier token", async () => {
      await register("two@example.com");
      await request(app).post("/api/auth/forgot-password").send({ email: "two@example.com" });
      const first = tokenFromEmail();
      await request(app).post("/api/auth/forgot-password").send({ email: "two@example.com" });
      const second = tokenFromEmail();
      expect(first).not.toBe(second);
      expect((await request(app).post(`/api/auth/reset-password/${first}`).send({ password: "brandnewpass1" })).status).toBe(400);
      expect((await request(app).post(`/api/auth/reset-password/${second}`).send({ password: "brandnewpass1" })).status).toBe(200);
    });
  });

  // ------------------------------------------------------ vendor registration
  describe("vendor registration categories", () => {
    const reg = (body) =>
      request(app)
        .post("/api/auth/register")
        .send({ name: "Vee", email: `v${Math.random()}@example.com`, phone: "08011112222", password: "password123", role: "vendor", businessName: "Glow Studio", ...body });

    test("type, offering and sub-categories are stored from the form", async () => {
      const res = await reg({ businessType: "salon", offering: "both", categories: ["Braiding", " braiding ", "Nails"] });
      expect(res.status).toBe(201);
      const v = await Vendor.findOne({ businessName: "Glow Studio" });
      expect(v).toMatchObject({ type: "salon", offering: "both" });
      expect(v.categories).toEqual(["Braiding", "Nails"]);
    });

    test("the offering defaults from the type", async () => {
      await reg({ businessType: "salon" });
      expect((await Vendor.findOne({ businessName: "Glow Studio" })).offering).toBe("services");
    });

    test("a bad combination creates no user at all", async () => {
      const email = "ghost@example.com";
      const res = await reg({ email, businessType: "repairs", offering: "products" });
      expect(res.status).toBe(400);
      expect(await User.findOne({ email })).toBeNull();
    });

    test("a vendor can change offering later, and filters find them", async () => {
      await reg({ email: "own@example.com", businessType: "beauty", offering: "products" });
      const login = await request(app).post("/api/auth/login").send({ email: "own@example.com", password: "password123" });
      const token = login.body.data.token;

      const bad = await request(app).put("/api/vendors/me").set(auth(token)).send({ type: "grocery", offering: "services" });
      expect(bad.status).toBe(400);

      const ok = await request(app).put("/api/vendors/me").set(auth(token)).send({ offering: "both", categories: ["Wigs"], whatsappNumber: "0801 234 5678" });
      expect(ok.status).toBe(200);
      expect(ok.body.data).toMatchObject({ offering: "both", whatsappNumber: "2348012345678" });

      const found = await request(app).get("/api/vendors?offering=services");
      expect(found.body.data.map((v) => v.businessName)).toContain("Glow Studio");
      const bySearch = await request(app).get("/api/vendors?search=wigs");
      expect(bySearch.body.data).toHaveLength(1);
    });
  });

  // ------------------------------------------------------ services & bookings
  describe("services and bookings", () => {
    async function makeServiceStore(settings = {}, offering = "services") {
      const { user, token } = await makeUser({ role: "vendor", referralCode: undefined });
      const vendor = await Vendor.create({
        owner: user._id,
        businessName: "Fade Lab",
        type: "salon",
        offering,
        isApproved: true,
        isOpen: true,
        openingHours: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((day) => ({ day, open: "09:00", close: "18:00" })),
        bookingSettings: { slotIntervalMins: 30, capacityPerSlot: 1, minNoticeMins: 0, maxAdvanceDays: 30, autoConfirm: false, ...settings },
      });
      const service = await Service.create({ vendor: vendor._id, name: "Haircut", price: 3000, durationMins: 60 });
      return { user, token, vendor, service };
    }

    // Tomorrow 10:00 store time.
    const tomorrow = () => {
      const d = localDateStr(new Date(Date.now() + 86400000));
      return { dateStr: d, startsAt: localToDate(d, 10 * 60).toISOString() };
    };
    const book = (token, store, startsAt, extra = {}) =>
      request(app).post("/api/bookings").set(auth(token)).send({ vendorId: store.vendor._id, serviceId: store.service._id, startsAt, ...extra });

    test("a products-only store can't create services; a services store can", async () => {
      const products = await makeServiceStore({}, "products");
      const denied = await request(app).post("/api/services").set(auth(products.token)).send({ name: "Fitting", price: 500 });
      expect(denied.status).toBe(409);

      const store = await makeServiceStore();
      const ok = await request(app).post("/api/services").set(auth(store.token)).send({ name: "Beard trim", price: 1500, durationMins: 20 });
      expect(ok.status).toBe(201);
      const list = await request(app).get(`/api/services/vendor/${store.vendor._id}`);
      expect(list.body.data.map((s) => s.name).sort()).toEqual(["Beard trim", "Haircut"]);
    });

    test("a vendor can't edit another store's service", async () => {
      const a = await makeServiceStore();
      const b = await makeServiceStore();
      const res = await request(app).put(`/api/services/${a.service._id}`).set(auth(b.token)).send({ price: 1 });
      expect(res.status).toBe(404);
    });

    test("availability lists slots, booking takes one, and it disappears", async () => {
      const store = await makeServiceStore();
      const { token } = await makeUser();
      const { dateStr, startsAt } = tomorrow();
      const q = `vendorId=${store.vendor._id}&serviceId=${store.service._id}&date=${dateStr}`;

      const before = await request(app).get(`/api/bookings/availability?${q}`);
      expect(before.status).toBe(200);
      expect(before.body.data.slots.find((s) => s.startsAt === startsAt).available).toBe(true);

      const res = await book(token, store, startsAt, { contactName: "Ada", contactPhone: "08011112222" });
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ status: "pending", bookingCode: expect.stringMatching(/^BK-/), serviceName: "Haircut" });

      const after = await request(app).get(`/api/bookings/availability?${q}`);
      expect(after.body.data.slots.find((s) => s.startsAt === startsAt).available).toBe(false);

      const again = await book((await makeUser()).token, store, startsAt, { contactName: "Bola", contactPhone: "08022223333" });
      expect(again.status).toBe(409);
    });

    test("people racing for the last place never double-book it", async () => {
      const store = await makeServiceStore();
      const { startsAt } = tomorrow();
      const users = await Promise.all([makeUser(), makeUser(), makeUser()]);
      const results = await Promise.all(users.map((u) => book(u.token, store, startsAt, { contactName: "X", contactPhone: "08011112222" })));
      // In a dead heat everyone may be asked to retry, but never more than one gets the slot.
      expect(results.filter((r) => r.status === 201).length).toBeLessThanOrEqual(1);
      expect(await Booking.countDocuments({ vendor: store.vendor._id })).toBeLessThanOrEqual(1);
      results.filter((r) => r.status !== 201).forEach((r) => expect(r.status).toBe(409));
    });

    test("capacity 2 allows two and refuses the third", async () => {
      const store = await makeServiceStore({ capacityPerSlot: 2 });
      const { startsAt } = tomorrow();
      const codes = [];
      for (let i = 0; i < 3; i += 1) {
        const u = await makeUser();
        codes.push((await book(u.token, store, startsAt, { contactName: "X", contactPhone: "08011112222" })).status);
      }
      expect(codes).toEqual([201, 201, 409]);
    });

    test("rejects times that aren't offered, in the past, or too far ahead", async () => {
      const store = await makeServiceStore();
      const { token } = await makeUser();
      const { dateStr } = tomorrow();
      const odd = localToDate(dateStr, 10 * 60 + 7).toISOString(); // not on the 30-minute grid
      expect((await book(token, store, odd, { contactName: "X", contactPhone: "1" })).status).toBe(409);
      const past = new Date(Date.now() - 86400000).toISOString();
      expect((await book(token, store, past, { contactName: "X", contactPhone: "1" })).status).toBe(400);
      const far = localToDate(localDateStr(new Date(Date.now() + 90 * 86400000)), 600).toISOString();
      expect((await book(token, store, far, { contactName: "X", contactPhone: "1" })).status).toBe(400);
    });

    test("auto-confirm stores confirm instantly", async () => {
      const store = await makeServiceStore({ autoConfirm: true });
      const { token } = await makeUser();
      const res = await book(token, store, tomorrow().startsAt, { contactName: "X", contactPhone: "08011112222" });
      expect(res.body.data.status).toBe("confirmed");
    });

    test("a products-only store takes no bookings", async () => {
      const store = await makeServiceStore({}, "products");
      const { token } = await makeUser();
      expect((await book(token, store, tomorrow().startsAt, { contactName: "X", contactPhone: "1" })).status).toBe(409);
    });

    test("vendor confirms, completes; customer sees it; transitions are enforced", async () => {
      const store = await makeServiceStore();
      const cust = await makeUser();
      const b = (await book(cust.token, store, tomorrow().startsAt, { contactName: "Ada", contactPhone: "08011112222" })).body.data;

      const setStatus = (status, token = store.token) => request(app).patch(`/api/bookings/${b._id}/status`).set(auth(token)).send({ status });

      expect((await setStatus("completed")).status).toBe(400); // can't complete before confirming
      expect((await setStatus("confirmed")).status).toBe(200);
      expect((await setStatus("no_show")).status).toBe(400); // hasn't happened yet
      expect((await setStatus("completed")).status).toBe(200);
      expect((await setStatus("cancelled")).status).toBe(400); // already finished

      const other = await makeServiceStore();
      expect((await setStatus("confirmed", other.token)).status).toBe(404); // someone else's store

      const mine = await request(app).get("/api/bookings/mine?scope=past").set(auth(cust.token));
      expect(mine.body.data[0]).toMatchObject({ status: "completed" });
      expect(mine.body.data[0].contactPhone).toBeUndefined(); // the customer view doesn't echo contact fields
    });

    test("declining or cancelling frees the slot; the customer can cancel their own", async () => {
      const store = await makeServiceStore();
      const { startsAt } = tomorrow();
      const c1 = await makeUser();
      const b1 = (await book(c1.token, store, startsAt, { contactName: "A", contactPhone: "08011112222" })).body.data;
      await request(app).patch(`/api/bookings/${b1._id}/status`).set(auth(store.token)).send({ status: "declined", reason: "Fully booked" });

      const c2 = await makeUser();
      const b2 = await book(c2.token, store, startsAt, { contactName: "B", contactPhone: "08022223333" });
      expect(b2.status).toBe(201);

      const stranger = await makeUser();
      expect((await request(app).patch(`/api/bookings/${b2.body.data._id}/cancel`).set(auth(stranger.token))).status).toBe(404);
      expect((await request(app).patch(`/api/bookings/${b2.body.data._id}/cancel`).set(auth(c2.token))).status).toBe(200);
      expect((await book((await makeUser()).token, store, startsAt, { contactName: "C", contactPhone: "08033334444" })).status).toBe(201);
    });

    test("summary counts and the vendor list", async () => {
      const store = await makeServiceStore();
      const { startsAt } = tomorrow();
      await book((await makeUser()).token, store, startsAt, { contactName: "A", contactPhone: "08011112222" });
      const summary = await request(app).get("/api/bookings/vendor/summary").set(auth(store.token));
      expect(summary.body.data).toMatchObject({ pending: 1, upcoming: 1 });
      const list = await request(app).get("/api/bookings/vendor?status=pending").set(auth(store.token));
      expect(list.body.data).toHaveLength(1);
      expect(list.body.data[0].contactPhone).toBe("08011112222");
    });

    test("orders can't be placed with a services-only store", async () => {
      const store = await makeServiceStore();
      const item = await MenuItem.create({ vendor: store.vendor._id, name: "Pomade", price: 1000 });
      const { token } = await makeUser();
      const res = await request(app)
        .post("/api/orders")
        .set(auth(token))
        .send({ vendorId: store.vendor._id, items: [{ menuItemId: item._id, quantity: 1 }], orderType: "pickup", payment: { provider: "paystack", reference: "r1" } });
      expect(res.status).toBe(409);
    });
  });

  // ------------------------------------------------------------ open waybills
  describe("rider-less (open) waybills", () => {
    const body = {
      sender: { name: "Client One", email: "client@example.com", phone: "08055556666" },
      pickup: { address: "12 Ikot Ekpene Rd, Uyo", lat: 5.03, lng: 7.91 },
      dropoff: { address: "5 Aka Rd, Uyo", lat: 5.05, lng: 7.93, contactName: "Receiver", contactPhone: "08033334444" },
      package: { description: "Documents", size: "small" },
    };

    async function openPaidWaybill() {
      const sub = await request(app).post("/api/public/waybills").send(body); // no riderCode
      expect(sub.status).toBe(201);
      const { waybillId, amountKobo } = sub.body.data;
      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo });
      await request(app).post(`/api/public/waybills/${waybillId}/confirm`);
      return waybillId;
    }

    test("no rider code means an open waybill with no rider yet; tracking says it is searching", async () => {
      const waybillId = await openPaidWaybill();
      const w = await Waybill.findOne({ waybillId });
      expect(w).toMatchObject({ dispatch: "open", status: "created", rider: null });
      const track = await request(app).get(`/api/public/waybills/${waybillId}`);
      expect(track.status).toBe(200);
      expect(track.body.data).toMatchObject({ searchingForRider: true, rider: null });
    });

    test("a quote needs no rider", async () => {
      const res = await request(app).post("/api/public/waybills/quote").send({ pickup: body.pickup, dropoff: body.dropoff, size: "small" });
      expect(res.status).toBe(200);
      expect(res.body.data.fee).toBe(1100);
    });

    test("riders see the board, one claims it, the second gets a 409, and it leaves the board", async () => {
      const waybillId = await openPaidWaybill();
      const a = await makeRider();
      const b = await makeRider();

      const board = await request(app).get("/api/riders/me/waybills/open").set(auth(a.token));
      expect(board.body.data.map((w) => w.waybillId)).toEqual([waybillId]);
      expect(board.body.data[0].riderPayout).toBeGreaterThan(0);
      expect(JSON.stringify(board.body)).not.toMatch(/client@example|08055556666/); // sender contact stays private until claimed

      const [r1, r2] = await Promise.all([
        request(app).post(`/api/riders/me/waybills/${waybillId}/claim`).set(auth(a.token)),
        request(app).post(`/api/riders/me/waybills/${waybillId}/claim`).set(auth(b.token)),
      ]);
      expect([r1.status, r2.status].sort()).toEqual([200, 409]);

      const winner = r1.status === 200 ? a : b;
      const loser = r1.status === 200 ? b : a;
      expect((await request(app).get("/api/riders/me/waybills/open").set(auth(loser.token))).body.data).toHaveLength(0);
      expect((await request(app).get("/api/riders/me/waybills").set(auth(winner.token))).body.data.map((w) => w.waybillId)).toEqual([waybillId]);

      const track = await request(app).get(`/api/public/waybills/${waybillId}`);
      expect(track.body.data.searchingForRider).toBe(false);
      expect(track.body.data.rider).toBeTruthy();
    });

    test("an unapproved rider can't claim", async () => {
      const waybillId = await openPaidWaybill();
      const r = await makeRider({ isApproved: false });
      expect((await request(app).post(`/api/riders/me/waybills/${waybillId}/claim`).set(auth(r.token))).status).toBe(403);
    });

    test("a rider who backs out puts it back on the board without a refund", async () => {
      const waybillId = await openPaidWaybill();
      const a = await makeRider();
      await request(app).post(`/api/riders/me/waybills/${waybillId}/claim`).set(auth(a.token));
      const out = await request(app).patch(`/api/riders/me/waybills/${waybillId}/status`).set(auth(a.token)).send({ status: "cancelled" });
      expect(out.status).toBe(200);
      const w = await Waybill.findOne({ waybillId });
      expect(w).toMatchObject({ status: "created", rider: null, refundDue: false });
    });

    test("the sender can cancel an unclaimed waybill and it is flagged for refund; a claimed one can't be cancelled", async () => {
      const first = await openPaidWaybill();
      const res = await request(app).post(`/api/public/waybills/${first}/cancel`);
      expect(res.status).toBe(200);
      expect(await Waybill.findOne({ waybillId: first })).toMatchObject({ status: "cancelled", refundDue: true });

      const second = await openPaidWaybill();
      const rider = await makeRider();
      await request(app).post(`/api/riders/me/waybills/${second}/claim`).set(auth(rider.token));
      expect((await request(app).post(`/api/public/waybills/${second}/cancel`)).status).toBe(409);
    });

    test("unclaimed waybills expire after the window and are flagged for refund", async () => {
      const waybillId = await openPaidWaybill();
      await Waybill.updateOne({ waybillId }, { "payment.paidAt": new Date(Date.now() - 3 * 3600 * 1000) });
      expect(await expireUnclaimedWaybills()).toBe(1);
      expect(await Waybill.findOne({ waybillId })).toMatchObject({ status: "cancelled", refundDue: true });
    });

    test("the public rider directory lists approved, accepting riders and hides everything else", async () => {
      const near = await makeRider({ currentLocation: { type: "Point", coordinates: [7.92, 5.04] } }, { name: "Near Rider" });
      await makeRider({ currentLocation: { type: "Point", coordinates: [3.4, 6.5] } }, { name: "Lagos Rider" });
      await makeRider({ isApproved: false }, { name: "Unapproved" });
      await makeRider({ acceptingWaybills: false }, { name: "Not Taking" });

      const nearby = await request(app).get("/api/public/riders?lat=5.03&lng=7.91&radiusKm=15");
      expect(nearby.status).toBe(200);
      expect(nearby.body.data.map((r) => r.name)).toEqual(["Near Rider"]);
      expect(nearby.body.data[0].distanceKm).toBeGreaterThanOrEqual(0);
      expect(nearby.body.data[0].publicCode).toBe(near.rider.publicCode);

      const all = await request(app).get("/api/public/riders");
      expect(all.body.data.map((r) => r.name).sort()).toEqual(["Lagos Rider", "Near Rider"]);
      expect(JSON.stringify(all.body)).not.toMatch(/balance|revenue|email|password/);
    });
  });
});
