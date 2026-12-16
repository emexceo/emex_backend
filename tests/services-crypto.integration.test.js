// Full-stack tests for: paid bookings (platform's 10%), vendor rules (home visit,
// laundry pickup, membership), refunds, and the Crypto Hub.
// Needs MongoDB like the other integration tests (in-memory by default).
const request = require("supertest");

jest.mock("../src/utils/sendEmail", () => jest.fn().mockResolvedValue({}));
jest.mock("../src/services/paystackService", () => ({
  verifyTransaction: jest.fn(),
  isValidWebhookSignature: jest.requireActual("../src/services/paystackService").isValidWebhookSignature,
  listBanks: jest.fn().mockResolvedValue([{ code: "058", name: "GTBank" }]),
  resolveAccount: jest.fn().mockResolvedValue({ accountName: "ADA OBI" }),
  createTransferRecipient: jest.fn(),
  initiateTransfer: jest.fn(),
}));
jest.mock("../src/utils/geo", () => ({
  ...jest.requireActual("../src/utils/geo"),
  getRoadDistanceKm: jest.fn().mockResolvedValue({ distanceKm: 6, durationMin: 12, isRoadDistance: true }),
}));

const db = require("./helpers/db");
const { makeUser } = require("./helpers/factory");
const paystack = require("../src/services/paystackService");
const app = require("../src/app");
const Vendor = require("../src/models/Vendor");
const Service = require("../src/models/Service");
const Booking = require("../src/models/Booking");
const VendorRules = require("../src/models/VendorRules");
const CryptoOffer = require("../src/models/CryptoOffer");
const CryptoHubSettings = require("../src/models/CryptoHubSettings");
const { localDateStr, localToDate, sweepBookings } = require("../src/services/bookingService");

const describeDb = db.dbTestsEnabled ? describe : describe.skip;
const auth = (token) => ({ Authorization: `Bearer ${token}` });
const ADDR_TRC20 = "TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE";

describeDb("service payments, rules and crypto hub", () => {
  beforeAll(db.connect, 120000);
  afterAll(db.disconnect);
  beforeEach(async () => {
    await db.clear();
    jest.clearAllMocks();
    process.env.BOOKING_PAYMENT_REQUIRED = "true"; // the default in production
  });
  afterAll(() => {
    process.env.BOOKING_PAYMENT_REQUIRED = "false"; // back to the suite default
  });

  async function makeStore({ type = "salon", price = 3000, settings = {}, rules } = {}) {
    const { user, token } = await makeUser({ role: "vendor", referralCode: undefined });
    const vendor = await Vendor.create({
      owner: user._id,
      businessName: "Fade Lab",
      type,
      offering: "services",
      isApproved: true,
      isOpen: true,
      openingHours: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((day) => ({ day, open: "09:00", close: "18:00" })),
      bookingSettings: { slotIntervalMins: 30, capacityPerSlot: 1, minNoticeMins: 0, maxAdvanceDays: 30, autoConfirm: false, ...settings },
    });
    const service = await Service.create({ vendor: vendor._id, name: "Haircut", price, durationMins: 60 });
    if (rules) await VendorRules.create({ vendor: vendor._id, ...rules });
    return { user, token, vendor, service };
  }
  const tomorrow = (h = 10) => {
    const d = localDateStr(new Date(Date.now() + 86400000));
    return localToDate(d, h * 60).toISOString();
  };
  const book = (token, store, startsAt, extra = {}) =>
    request(app).post("/api/bookings").set(auth(token)).send({ vendorId: store.vendor._id, serviceId: store.service._id, startsAt, contactName: "Ada", contactPhone: "08011112222", ...extra });
  const paid = (booking) => paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: Math.round(booking.money.total * 100) });
  const payAndConfirm = async (token, created) => {
    const stored = await Booking.findById(created.body.data._id);
    paid(stored);
    return request(app).post(`/api/bookings/${stored._id}/confirm`).set(auth(token));
  };

  describe("paid bookings: the platform keeps 10%", () => {
    test("book, pay, vendor completes, earnings reach the wallet minus 10%", async () => {
      const store = await makeStore();
      const { token } = await makeUser();
      const startsAt = tomorrow();

      const created = await book(token, store, startsAt);
      expect(created.status).toBe(201);
      expect(created.body.data.status).toBe("awaiting_payment");
      expect(created.body.payment).toMatchObject({ reference: expect.stringMatching(/^EMXBK-/) });
      const b = await Booking.findById(created.body.data._id);
      expect(b.money).toMatchObject({ base: 3000, platformFee: 300, vendorEarning: 2700 });
      expect(b.money.total).toBe(b.money.base + b.money.processingFee);

      // Held while unpaid: nobody else can take it, and the store doesn't see it yet.
      expect((await book((await makeUser()).token, store, startsAt)).status).toBe(409);
      const hidden = await request(app).get("/api/bookings/vendor").set(auth(store.token));
      expect(hidden.body.data).toHaveLength(0);

      const confirmed = await payAndConfirm(token, created);
      expect(confirmed.status).toBe(200);
      expect(confirmed.body.data.status).toBe("pending");
      expect(confirmed.body.data.payment.status).toBe("paid");

      // Confirming twice doesn't pay twice.
      expect((await payAndConfirm(token, created)).status).toBe(200);

      const seen = await request(app).get("/api/bookings/vendor").set(auth(store.token));
      expect(seen.body.data).toHaveLength(1);
      expect(seen.body.data[0].earnings).toMatchObject({ base: 3000, platformFee: 300, vendorEarning: 2700, settled: false });

      await request(app).patch(`/api/bookings/${b._id}/status`).set(auth(store.token)).send({ status: "confirmed" });
      await Booking.updateOne({ _id: b._id }, { startsAt: new Date(Date.now() - 3600000), endsAt: new Date(Date.now() - 60000) });
      const done = await request(app).patch(`/api/bookings/${b._id}/status`).set(auth(store.token)).send({ status: "completed" });
      expect(done.status).toBe(200);

      const wallet = await request(app).get("/api/vendors/me/wallet").set(auth(store.token));
      expect(wallet.status).toBe(200);
      expect(wallet.body.data.totalEarned).toBe(2700);
    });

    test("a payment for the wrong amount is refused and the booking stays unpaid", async () => {
      const store = await makeStore();
      const { token } = await makeUser();
      const created = await book(token, store, tomorrow());
      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: 100 });
      const res = await request(app).post(`/api/bookings/${created.body.data._id}/confirm`).set(auth(token));
      expect(res.status).toBe(400);
      expect((await Booking.findById(created.body.data._id)).status).toBe("awaiting_payment");
    });

    test("an unpaid hold runs out, frees the slot, and the sweep marks it expired", async () => {
      const store = await makeStore();
      const startsAt = tomorrow();
      const created = await book((await makeUser()).token, store, startsAt);
      await Booking.updateOne({ _id: created.body.data._id }, { holdExpiresAt: new Date(Date.now() - 1000) });

      expect((await book((await makeUser()).token, store, startsAt)).status).toBe(201); // slot is free again
      await sweepBookings();
      expect((await Booking.findById(created.body.data._id)).status).toBe("expired");
    });

    test("a store declining a paid booking refunds the customer in full", async () => {
      const store = await makeStore();
      const { token } = await makeUser();
      const created = await book(token, store, tomorrow());
      await payAndConfirm(token, created);
      const res = await request(app).patch(`/api/bookings/${created.body.data._id}/status`).set(auth(store.token)).send({ status: "declined", reason: "Sick today" });
      expect(res.status).toBe(200);
      const b = await Booking.findById(created.body.data._id);
      expect(b.refund).toMatchObject({ status: "due", amount: b.money.total });
      expect(b.settlement.vendorEarning).toBe(0);
    });

    test("a late cancellation keeps the store's agreed share; an early one refunds everything", async () => {
      const store = await makeStore({ rules: { policy: { freeCancelHoursBefore: 48, lateCancelFeePercent: 50, noShowFeePercent: 100, arrivalGraceMins: 15 } } });
      const { token } = await makeUser();
      const created = await book(token, store, tomorrow());
      await payAndConfirm(token, created);
      await request(app).patch(`/api/bookings/${created.body.data._id}/status`).set(auth(store.token)).send({ status: "confirmed" });

      const res = await request(app).patch(`/api/bookings/${created.body.data._id}/cancel`).set(auth(token)).send({});
      expect(res.status).toBe(200);
      const b = await Booking.findById(created.body.data._id);
      expect(b.settlement).toMatchObject({ outcome: "late_cancel", retained: 1500, platformFee: 150, vendorEarning: 1350 });
      expect(b.refund).toMatchObject({ status: "due", amount: 1500 });
    });
  });

  describe("vendor rules", () => {
    test("laundry: pickup costs extra and needs an address; drop-off is free", async () => {
      const store = await makeStore({ type: "laundry", rules: { fulfilment: { dropOff: { enabled: true }, pickup: { enabled: true, feeNgn: 800, radiusKm: 0, areas: ["Yaba"] }, turnaroundHours: 48 } } });
      const { token } = await makeUser();
      const q = await request(app).post("/api/bookings/quote").set(auth(token)).send({ vendorId: store.vendor._id, serviceId: store.service._id });
      expect(q.body.data.modes.map((m) => m.mode)).toEqual(["drop_off", "pickup"]);

      const noAddr = await book(token, store, tomorrow(), { mode: "pickup" });
      expect(noAddr.status).toBe(400);
      const outside = await book(token, store, tomorrow(), { mode: "pickup", address: "12 Admiralty Way, Lekki" });
      expect(outside.status).toBe(400);
      const ok = await book(token, store, tomorrow(), { mode: "pickup", address: "12 Herbert Macaulay Way, Yaba" });
      expect(ok.status).toBe(201);
      const b = await Booking.findById(ok.body.data._id);
      expect(b.money).toMatchObject({ servicePrice: 3000, fulfilmentFee: 800, base: 3800, platformFee: 380 });
      expect(b.fulfilment).toMatchObject({ mode: "pickup" });
    });

    test("barber home visit: only offered when the store allows it, and not for services marked in-store", async () => {
      const store = await makeStore({ rules: { homeService: { enabled: true, only: false, feeNgn: 2000, radiusKm: 0, areas: [], extraNoticeMins: 0 } } });
      const { token } = await makeUser();
      const q = await request(app).post("/api/bookings/quote").set(auth(token)).send({ vendorId: store.vendor._id, serviceId: store.service._id });
      expect(q.body.data.modes.map((m) => m.mode)).toEqual(["in_store", "home_visit"]);

      await Service.updateOne({ _id: store.service._id }, { homeEligible: false });
      const q2 = await request(app).post("/api/bookings/quote").set(auth(token)).send({ vendorId: store.vendor._id, serviceId: store.service._id });
      expect(q2.body.data.modes.map((m) => m.mode)).toEqual(["in_store"]);
      expect((await book(token, store, tomorrow(), { mode: "home_visit", address: "5 Allen Avenue, Ikeja" })).status).toBe(400);
    });

    test("a vendor saves rules for their type; sections that don't apply are ignored", async () => {
      const store = await makeStore({ type: "laundry" });
      const res = await request(app).put("/api/rules/mine").set(auth(store.token)).send({ fulfilment: { pickup: { enabled: true, feeNgn: 500 } }, membership: { mode: "required" }, house: { rules: ["No starch on silk"] } });
      expect(res.status).toBe(200);
      expect(res.body.data.rules.membership).toBeUndefined();
      expect(res.body.data.rules.fulfilment.pickup).toMatchObject({ enabled: true, feeNgn: 500 });
      const pub = await request(app).get(`/api/rules/vendor/${store.vendor._id}`);
      expect(pub.body.data.rules.house.rules).toEqual(["No starch on silk"]);
    });

    test("gym membership: booking is blocked until a plan is bought, then member pricing applies", async () => {
      const store = await makeStore({ type: "gym", price: 2000, rules: { membership: { mode: "required", plans: [{ id: "pl_month", name: "Monthly", description: "", priceNgn: 20000, durationDays: 30, bookingDiscountPercent: 50, maxBookingsPerWeek: 0, isActive: true }] } } });
      const { token } = await makeUser();
      expect((await book(token, store, tomorrow())).status).toBe(403);

      const buy = await request(app).post("/api/memberships").set(auth(token)).send({ vendorId: store.vendor._id, planId: "pl_month" });
      expect(buy.status).toBe(201);
      expect(buy.body.payment.amountKobo).toBeGreaterThan(2000000);
      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: buy.body.payment.amountKobo });
      const active = await request(app).post(`/api/memberships/${buy.body.data._id}/confirm`).set(auth(token));
      expect(active.body.data.status).toBe("active");

      const res = await book(token, store, tomorrow());
      expect(res.status).toBe(201);
      expect((await Booking.findById(res.body.data._id)).money).toMatchObject({ servicePrice: 2000, discount: 1000, base: 1000, platformFee: 100 });
    });
  });

  describe("crypto hub", () => {
    const seed = async () => {
      await CryptoHubSettings.create({ key: "hub", enabled: true, bankAccounts: [{ id: "ba_1", bankName: "Zenith", accountNumber: "1012345678", accountName: "Emexstores Ltd", isActive: true }] });
      const buy = await CryptoOffer.create({ type: "buy", token: { symbol: "USDT" }, network: "TRC20", rate: 1650, txTimeMins: 10 });
      const sell = await CryptoOffer.create({ type: "sell", token: { symbol: "USDT" }, network: "TRC20", rate: 1600, depositAddress: ADDR_TRC20 });
      return { buy, sell };
    };

    test("public hub lists offers without revealing deposit addresses", async () => {
      await seed();
      const res = await request(app).get("/api/crypto/hub");
      expect(res.status).toBe(200);
      expect(res.body.data.offers).toHaveLength(2);
      expect(JSON.stringify(res.body.data)).not.toContain(ADDR_TRC20);
    });

    test("buy: wallet is checked against the network, order shows where to pay, then proof moves it on", async () => {
      const { buy } = await seed();
      const { token } = await makeUser();
      const bad = await request(app).post("/api/crypto/orders").set(auth(token)).send({ offerId: buy._id, amount: 100, walletAddress: "0x52908400098527886E0F7030069857D2E4169EE7" });
      expect(bad.status).toBe(400);

      const res = await request(app).post("/api/crypto/orders").set(auth(token)).send({ offerId: buy._id, amount: 100, walletAddress: ADDR_TRC20 });
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ type: "buy", amountNgn: 165000, receiveAmount: 100, status: "awaiting_customer", code: expect.stringMatching(/^CX-/) });
      expect(res.body.data.instructions).toMatchObject({ kind: "pay_bank", accountNumber: "1012345678" });

      const sub = await request(app).post(`/api/crypto/orders/${res.body.data._id}/submit`).set(auth(token)).send({ reference: "Transfer from Ada Obi" });
      expect(sub.body.data.status).toBe("submitted");
    });

    test("sell: bank account is verified, and one tx hash can't back two orders", async () => {
      const { sell } = await seed();
      const { token } = await makeUser();
      const place = () => request(app).post("/api/crypto/orders").set(auth(token)).send({ offerId: sell._id, amount: 50, bankCode: "058", accountNumber: "0123456789" });
      const a = await place();
      const b = await place();
      expect(a.status).toBe(201);
      expect(a.body.data.payout.accountName).toBe("ADA OBI");
      expect(a.body.data.receiveAmount).toBe(80000);

      const hash = "a".repeat(64);
      expect((await request(app).post(`/api/crypto/orders/${a.body.data._id}/submit`).set(auth(token)).send({ txHash: hash })).status).toBe(200);
      expect((await request(app).post(`/api/crypto/orders/${b.body.data._id}/submit`).set(auth(token)).send({ txHash: hash })).status).toBe(409);
    });

    test("amount limits and a paused hub are enforced", async () => {
      const { buy } = await seed();
      await CryptoOffer.updateOne({ _id: buy._id }, { minAmount: 10 });
      const { token } = await makeUser();
      expect((await request(app).post("/api/crypto/orders").set(auth(token)).send({ offerId: buy._id, amount: 1, walletAddress: ADDR_TRC20 })).status).toBe(400);
      await CryptoHubSettings.updateOne({ key: "hub" }, { enabled: false });
      expect((await request(app).post("/api/crypto/orders").set(auth(token)).send({ offerId: buy._id, amount: 20, walletAddress: ADDR_TRC20 })).status).toBe(503);
    });

    test("nobody can register a crypto store, and no orphan account is left behind", async () => {
      const email = `crypto${Math.random()}@example.com`;
      const res = await request(app)
        .post("/api/auth/register")
        .send({ name: "Vee", email, phone: "08011112222", password: "password123", role: "vendor", businessName: "Quick USDT", businessType: "crypto exchange" });
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/Crypto Hub/);
      expect(await require("../src/models/User").countDocuments({ email })).toBe(0);
    });
  });
});
