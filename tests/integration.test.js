// Full-stack tests against a real MongoDB (in-memory by default, see tests/helpers/db.js).
// Paystack, e-mail and road routing are mocked: nothing here touches the network.
const request = require("supertest");
const crypto = require("crypto");

jest.mock("../src/utils/sendEmail", () => jest.fn().mockResolvedValue({}));
jest.mock("../src/services/paystackService", () => ({
  verifyTransaction: jest.fn(),
  isValidWebhookSignature: jest.requireActual("../src/services/paystackService").isValidWebhookSignature,
  listBanks: jest.fn().mockResolvedValue([{ name: "Test Bank", code: "058" }]),
  resolveAccount: jest.fn().mockResolvedValue({ accountName: "TEST ACCOUNT" }),
  createTransferRecipient: jest.fn().mockResolvedValue("RCP_test"),
  initiateTransfer: jest.fn().mockResolvedValue({ status: "pending", transferCode: "TRF_1" }),
}));
jest.mock("../src/utils/geo", () => ({
  ...jest.requireActual("../src/utils/geo"),
  getRoadDistanceKm: jest.fn().mockResolvedValue({ distanceKm: 6, durationMin: 12, isRoadDistance: true }),
}));

const db = require("./helpers/db");
const { makeUser, makeRider, makeVendorWithItem, makeOrder } = require("./helpers/factory");
const paystack = require("../src/services/paystackService");
const app = require("../src/app");
const User = require("../src/models/User");
const Rider = require("../src/models/Rider");
const Order = require("../src/models/Order");
const Waybill = require("../src/models/Waybill");
const Payout = require("../src/models/Payout");
const PointsEntry = require("../src/models/PointsEntry");
const { awardReferralBonus } = require("../src/services/points");
const { advanceRiderOrder } = require("../src/services/riderOrders");
const { settlePayout } = require("../src/services/payouts");

const describeDb = db.dbTestsEnabled ? describe : describe.skip;

describeDb("integration", () => {
  beforeAll(db.connect, 120000);
  afterAll(db.disconnect);
  beforeEach(async () => {
    await db.clear();
    jest.clearAllMocks();
    process.env.MANUAL_PAYOUTS = "true";
  });

  const auth = (token) => ({ Authorization: `Bearer ${token}` });

  // ---------------------------------------------------------------- referrals
  describe("referrals", () => {
    const register = (body) =>
      request(app).post("/api/auth/register").send({ name: "New Person", phone: "08011112222", password: "password123", ...body });

    test("a new customer gets their own referral code", async () => {
      const res = await register({ email: "new@example.com" });
      expect(res.status).toBe(201);
      const user = await User.findOne({ email: "new@example.com" });
      expect(user.referralCode).toMatch(/^[A-Z0-9]{8}$/);
    });

    test("registering with a code links the referrer but pays nothing until verification", async () => {
      const { user: referrer } = await makeUser();
      const res = await register({ email: "friend@example.com", referralCode: referrer.referralCode.toLowerCase() });
      expect(res.status).toBe(201);

      const friend = await User.findOne({ email: "friend@example.com" });
      expect(String(friend.referredBy)).toBe(String(referrer._id));
      expect((await User.findById(referrer._id)).points).toBe(0);
    });

    test("verifying the email pays the referrer 2 points (₦100), once", async () => {
      const { user: referrer } = await makeUser();
      await register({ email: "friend@example.com", referralCode: referrer.referralCode });
      const friend = await User.findOne({ email: "friend@example.com" }).select("+verificationToken");
      expect(friend.verificationToken).toBeDefined();

      // Same step the email link performs
      const raw = friend.generateVerificationToken();
      await friend.save({ validateBeforeSave: false });
      const link = await request(app).get(`/api/auth/verify-email/${raw}`);
      expect(link.status).toBe(200);

      let r = await User.findById(referrer._id);
      expect(r.points).toBe(2);
      expect(r.pointsEarned).toBe(2);

      await awardReferralBonus(friend._id); // a second call must not pay again
      r = await User.findById(referrer._id);
      expect(r.points).toBe(2);
      expect(await PointsEntry.countDocuments({ user: referrer._id, type: "referral_bonus" })).toBe(1);
    });

    test("two simultaneous bonus attempts pay once", async () => {
      const { user: referrer } = await makeUser();
      const { user: friend } = await makeUser({ referredBy: referrer._id });
      await Promise.all([awardReferralBonus(friend._id), awardReferralBonus(friend._id), awardReferralBonus(friend._id)]);
      expect((await User.findById(referrer._id)).points).toBe(2);
    });

    test("an unknown code is rejected", async () => {
      const res = await register({ email: "x@example.com", referralCode: "ZZZZZZZZ" });
      expect(res.status).toBe(400);
      expect(await User.countDocuments({ email: "x@example.com" })).toBe(0);
    });

    test("a code can't be used with the owner's own phone number", async () => {
      const { user: referrer } = await makeUser({ phone: "08099998888" });
      const res = await register({ email: "me@example.com", phone: "08099998888", referralCode: referrer.referralCode });
      expect(res.status).toBe(400);
    });

    test("GET /referrals/me returns the code, points, rules and history", async () => {
      const { user, token } = await makeUser({ points: 4, pointsEarned: 4 });
      const res = await request(app).get("/api/referrals/me").set(auth(token));
      expect(res.status).toBe(200);
      expect(res.body.data.referralCode).toBe(user.referralCode);
      expect(res.body.data.points).toBe(4);
      expect(res.body.data.nairaValue).toBe(200);
      expect(res.body.data.rules).toMatchObject({ pointsPerReferral: 2, nairaPerPoint: 50, minWithdrawalNaira: 3000, minWithdrawalPoints: 60 });
      expect(res.body.data.canWithdraw).toBe(false);
    });

    test("an older account without a code gets one on first visit", async () => {
      const { user, token } = await makeUser({ referralCode: undefined });
      const res = await request(app).get("/api/referrals/me").set(auth(token));
      expect(res.body.data.referralCode).toMatch(/^[A-Z0-9]{8}$/);
      expect((await User.findById(user._id)).referralCode).toBe(res.body.data.referralCode);
    });

    const bank = { bankCode: "058", accountNumber: "0123456789" };

    test("withdrawing below ₦3,000 is refused and keeps the points", async () => {
      const { user, token } = await makeUser({ points: 59 }); // ₦2,950
      const res = await request(app).post("/api/referrals/withdraw").set(auth(token)).send(bank);
      expect(res.status).toBe(400);
      expect((await User.findById(user._id)).points).toBe(59);
    });

    test("withdrawing at ₦3,000 takes the points and queues a payout", async () => {
      const { user, token } = await makeUser({ points: 60 });
      const res = await request(app).post("/api/referrals/withdraw").set(auth(token)).send(bank);
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ amount: 3000, points: 60, status: "queued", pointsBalance: 0 });
      expect((await User.findById(user._id)).points).toBe(0);
      const payout = await Payout.findOne({ user: user._id });
      expect(payout.bank.accountName).toBe("TEST ACCOUNT");
      expect(await PointsEntry.countDocuments({ user: user._id, type: "withdrawal" })).toBe(1);
    });

    test("a second withdrawal while one is open is refused and nothing is lost", async () => {
      const { user, token } = await makeUser({ points: 130 });
      const first = await request(app).post("/api/referrals/withdraw").set(auth(token)).send({ ...bank, points: 60 });
      expect(first.status).toBe(201);
      const second = await request(app).post("/api/referrals/withdraw").set(auth(token)).send({ ...bank, points: 60 });
      expect(second.status).toBe(409);
      expect((await User.findById(user._id)).points).toBe(70);
    });

    test("double-clicking withdraw can't withdraw twice", async () => {
      const { user, token } = await makeUser({ points: 60 });
      const results = await Promise.all([1, 2, 3].map(() => request(app).post("/api/referrals/withdraw").set(auth(token)).send(bank)));
      expect(results.filter((r) => r.status === 201)).toHaveLength(1);
      expect((await User.findById(user._id)).points).toBe(0);
      expect(await Payout.countDocuments({ user: user._id })).toBe(1);
    });

    test("a failed payout gives the points back, once", async () => {
      const { user, token } = await makeUser({ points: 60 });
      await request(app).post("/api/referrals/withdraw").set(auth(token)).send(bank);
      const payout = await Payout.findOne({ user: user._id });

      await settlePayout(payout, "failed", { reason: "bank rejected" });
      await settlePayout(payout, "failed", { reason: "again" });
      expect((await User.findById(user._id)).points).toBe(60);
      expect(await PointsEntry.countDocuments({ user: user._id, type: "withdrawal_refund" })).toBe(1);
    });

    test("can't withdraw more points than owned", async () => {
      const { token } = await makeUser({ points: 70 });
      const res = await request(app).post("/api/referrals/withdraw").set(auth(token)).send({ ...bank, points: 500 });
      expect(res.status).toBe(400);
    });
  });

  // ------------------------------------------------------- orders and points
  describe("orders paid with points", () => {
    const pickupOrder = (vendor, item, extra = {}) => ({
      vendorId: String(vendor._id),
      orderType: "pickup",
      items: [{ menuItemId: String(item._id), quantity: 1 }],
      ...extra,
    });

    test("quote shows the points that can be used and what is left to pay", async () => {
      const { vendor, item } = await makeVendorWithItem(2000);
      const { token } = await makeUser({ points: 10 });
      const res = await request(app).post("/api/orders/quote").set(auth(token)).send({ ...pickupOrder(vendor, item), usePoints: true });
      expect(res.status).toBe(200);
      const d = res.body.data;
      expect(d.total).toBe(d.itemsTotal + d.deliveryFee + d.serviceFee);
      expect(d.points).toMatchObject({ balance: 10, applied: 10, value: 500 });
      expect(d.payable).toBe(d.total - 500);
      expect(typeof d.quoteToken).toBe("string");
    });

    test("points can pay for a whole order, with no Paystack call", async () => {
      const { vendor, item } = await makeVendorWithItem(2000);
      const { user, token } = await makeUser({ points: 100 }); // ₦5,000
      const quote = (await request(app).post("/api/orders/quote").set(auth(token)).send({ ...pickupOrder(vendor, item), usePoints: true })).body.data;
      expect(quote.payable).toBe(0);

      const res = await request(app)
        .post("/api/orders")
        .set(auth(token))
        .send({ ...pickupOrder(vendor, item), quoteToken: quote.quoteToken, pointsToUse: quote.points.applied });
      expect(res.status).toBe(201);
      expect(res.body.data.payment).toMatchObject({ method: "points", status: "paid", pointsUsed: quote.points.applied });
      expect(paystack.verifyTransaction).not.toHaveBeenCalled();

      expect((await User.findById(user._id)).points).toBe(100 - quote.points.applied);
      expect(await PointsEntry.countDocuments({ user: user._id, type: "order_payment" })).toBe(1);
    });

    test("points can top up a Paystack payment; the charge must equal total minus points", async () => {
      const { vendor, item } = await makeVendorWithItem(2000);
      const { user, token } = await makeUser({ points: 10 }); // ₦500
      const quote = (await request(app).post("/api/orders/quote").set(auth(token)).send({ ...pickupOrder(vendor, item), usePoints: true })).body.data;

      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: quote.payable * 100 });
      const res = await request(app)
        .post("/api/orders")
        .set(auth(token))
        .send({
          ...pickupOrder(vendor, item),
          quoteToken: quote.quoteToken,
          pointsToUse: 10,
          payment: { provider: "paystack", reference: "ref-topup-1" },
        });
      expect(res.status).toBe(201);
      expect(res.body.data.payment).toMatchObject({ method: "paystack", amount: quote.payable, pointsUsed: 10, pointsValue: 500 });
      expect((await User.findById(user._id)).points).toBe(0);
    });

    test("paying the wrong amount gives the points back and creates no order", async () => {
      const { vendor, item } = await makeVendorWithItem(2000);
      const { user, token } = await makeUser({ points: 10 });
      const quote = (await request(app).post("/api/orders/quote").set(auth(token)).send({ ...pickupOrder(vendor, item), usePoints: true })).body.data;

      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: 100 });
      const res = await request(app)
        .post("/api/orders")
        .set(auth(token))
        .send({ ...pickupOrder(vendor, item), quoteToken: quote.quoteToken, pointsToUse: 10, payment: { provider: "paystack", reference: "ref-bad-amt" } });
      expect(res.status).toBe(400);
      expect((await User.findById(user._id)).points).toBe(10);
      expect(await Order.countDocuments({})).toBe(0);
    });

    test("can't spend more points than owned, or more than the order is worth", async () => {
      const { vendor, item } = await makeVendorWithItem(2000);
      const { token } = await makeUser({ points: 5 });
      const res = await request(app).post("/api/orders").set(auth(token)).send({ ...pickupOrder(vendor, item), pointsToUse: 50 });
      expect(res.status).toBe(400);

      const rich = await makeUser({ points: 10_000 });
      const res2 = await request(app).post("/api/orders").set(auth(rich.token)).send({ ...pickupOrder(vendor, item), pointsToUse: 9_000 });
      expect(res2.status).toBe(400);
    });

    test("two orders racing for the same points can't both succeed", async () => {
      const { vendor, item } = await makeVendorWithItem(2000);
      const { user, token } = await makeUser({ points: 60 }); // an order needs 43 points: enough for one, not two
      const quote = (await request(app).post("/api/orders/quote").set(auth(token)).send({ ...pickupOrder(vendor, item), usePoints: true })).body.data;
      const send = () =>
        request(app).post("/api/orders").set(auth(token)).send({ ...pickupOrder(vendor, item), quoteToken: quote.quoteToken, pointsToUse: quote.points.applied, payment: { provider: "paystack", reference: `race-${crypto.randomUUID()}` } });
      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: quote.payable * 100 });
      const results = await Promise.all([send(), send()]);
      const created = results.filter((r) => r.status === 201).length;
      expect(created).toBe(1);
      expect((await User.findById(user._id)).points).toBeGreaterThanOrEqual(0);
    });

    test("the server sets the price, whatever the client says", async () => {
      const { vendor, item } = await makeVendorWithItem(2000);
      const { token } = await makeUser();
      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: 100 }); // ₦1
      const res = await request(app)
        .post("/api/orders")
        .set(auth(token))
        .send({ ...pickupOrder(vendor, item), pricing: { total: 1, itemsTotal: 1 }, payment: { provider: "paystack", reference: "cheap-1", amount: 1 } });
      expect(res.status).toBe(400); // ₦1 doesn't cover a ₦2,000+ order
      expect(await Order.countDocuments({})).toBe(0);
    });

    test("a Paystack reference can only be used for one order", async () => {
      const { vendor, item } = await makeVendorWithItem(2000);
      const { token } = await makeUser();
      const quote = (await request(app).post("/api/orders/quote").set(auth(token)).send(pickupOrder(vendor, item))).body.data;
      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: quote.total * 100 });
      const body = { ...pickupOrder(vendor, item), quoteToken: quote.quoteToken, payment: { provider: "paystack", reference: "same-ref" } };
      expect((await request(app).post("/api/orders").set(auth(token)).send(body)).status).toBe(201);
      expect((await request(app).post("/api/orders").set(auth(token)).send(body)).status).toBe(409);
    });

    test("cash on delivery is off by default", async () => {
      const { vendor, item } = await makeVendorWithItem(2000);
      const { token } = await makeUser();
      const res = await request(app).post("/api/orders").set(auth(token)).send({ ...pickupOrder(vendor, item), payment: { provider: "cash_on_delivery" } });
      expect(res.status).toBe(400);
    });

    test("cancelling an order returns its points once", async () => {
      const { vendor, item } = await makeVendorWithItem(2000);
      const { user, token } = await makeUser({ points: 100 });
      const quote = (await request(app).post("/api/orders/quote").set(auth(token)).send({ ...pickupOrder(vendor, item), usePoints: true })).body.data;
      const placed = await request(app).post("/api/orders").set(auth(token)).send({ ...pickupOrder(vendor, item), quoteToken: quote.quoteToken, pointsToUse: quote.points.applied });
      const id = placed.body.data._id;

      const cancel = await request(app).patch(`/api/orders/${id}/cancel`).set(auth(token)).send({ reason: "changed my mind" });
      expect(cancel.status).toBe(200);
      expect((await User.findById(user._id)).points).toBe(100);

      await request(app).patch(`/api/orders/${id}/cancel`).set(auth(token)).send({});
      expect((await User.findById(user._id)).points).toBe(100);
      expect(await PointsEntry.countDocuments({ user: user._id, type: "order_refund" })).toBe(1);
    });

    test("another customer can't read my order", async () => {
      const { vendor, item } = await makeVendorWithItem(2000);
      const me = await makeUser({ points: 100 });
      const other = await makeUser();
      const quote = (await request(app).post("/api/orders/quote").set(auth(me.token)).send({ ...pickupOrder(vendor, item), usePoints: true })).body.data;
      const placed = await request(app).post("/api/orders").set(auth(me.token)).send({ ...pickupOrder(vendor, item), quoteToken: quote.quoteToken, pointsToUse: quote.points.applied });
      const id = placed.body.data._id;

      expect((await request(app).get(`/api/orders/${id}`).set(auth(me.token))).status).toBe(200);
      expect((await request(app).get(`/api/orders/${id}`).set(auth(other.token))).status).toBe(404);
    });
  });

  // ------------------------------------------------- rider stats and payouts
  describe("rider delivery, revenue, balance and rating", () => {
    async function deliver(order, rider, minutes) {
      await advanceRiderOrder(rider._id, order._id, "picked_up");
      // Pretend the rider picked it up `minutes` ago
      await Order.updateOne({ _id: order._id }, { $set: { pickedUpAt: new Date(Date.now() - minutes * 60000) } });
      await advanceRiderOrder(rider._id, order._id, "on_the_way");
      return advanceRiderOrder(rider._id, order._id, "delivered");
    }

    test("a delivery records times, credits revenue and balance, and rates the rider", async () => {
      const { rider } = await makeRider();
      const { user: customer } = await makeUser();
      const { vendor } = await makeVendorWithItem();
      const order = await makeOrder({ customer, vendor, rider, riderPayout: 400 });
      await Rider.updateOne({ _id: rider._id }, { $push: { currentOrders: order._id } });

      const done = await deliver(order, rider, 20);
      expect(done.status).toBe("delivered");
      expect(done.pickedUpAt).toBeInstanceOf(Date);
      expect(done.deliveredAt).toBeInstanceOf(Date);
      expect(done.deliveryMinutes).toBeCloseTo(20, 0);

      const r = await Rider.findById(rider._id);
      expect(r.revenue).toBe(400);
      expect(r.balance).toBe(400);
      expect(r.numDeliveries).toBe(1);
      expect(r.currentOrders).toHaveLength(0);
      expect(r.avgDeliveryMinutes).toBeCloseTo(20, 0);
      expect(r.rating).toBeGreaterThan(4); // fast delivery, one sample: pulled toward the prior
    });

    test("average delivery time and rating follow several deliveries", async () => {
      const { rider } = await makeRider();
      const { user: customer } = await makeUser();
      const { vendor } = await makeVendorWithItem();
      for (const minutes of [10, 20, 30, 60]) {
        const order = await makeOrder({ customer, vendor, rider });
        await deliver(order, rider, minutes);
      }
      const r = await Rider.findById(rider._id);
      expect(r.numDeliveries).toBe(4);
      expect(r.avgDeliveryMinutes).toBeCloseTo(30, 0);
      expect(r.rating).toBe(3.7); // 30 min average: 5 - (30-15)/45*4
      expect(r.revenue).toBe(1600);
    });

    test("finishing the same order twice credits the rider once", async () => {
      const { rider } = await makeRider();
      const { user: customer } = await makeUser();
      const { vendor } = await makeVendorWithItem();
      const order = await makeOrder({ customer, vendor, rider, riderPayout: 500 });
      await deliver(order, rider, 15);

      const { completeDelivery } = require("../src/services/riderOrders");
      await completeDelivery(await Order.findById(order._id));
      await completeDelivery(await Order.findById(order._id));
      const r = await Rider.findById(rider._id);
      expect(r.revenue).toBe(500);
      expect(r.numDeliveries).toBe(1);
    });

    test("a rider can't move another rider's order or skip steps", async () => {
      const a = await makeRider();
      const b = await makeRider();
      const { user: customer } = await makeUser();
      const { vendor } = await makeVendorWithItem();
      const order = await makeOrder({ customer, vendor, rider: a.rider });

      await expect(advanceRiderOrder(b.rider._id, order._id, "picked_up")).rejects.toMatchObject({ statusCode: 404 });
      await expect(advanceRiderOrder(a.rider._id, order._id, "delivered")).rejects.toMatchObject({ statusCode: 400 });
    });

    test("the dashboard reports revenue, balance, average time and rating from the rider record", async () => {
      const { rider, token } = await makeRider();
      const { user: customer } = await makeUser();
      const { vendor } = await makeVendorWithItem();
      await deliver(await makeOrder({ customer, vendor, rider, riderPayout: 700 }), rider, 25);

      const res = await request(app).get("/api/riders/me/dashboard").set(auth(token));
      expect(res.status).toBe(200);
      expect(res.body.data.stats).toMatchObject({ totalDelivered: 1, totalRevenue: 700 });
      expect(res.body.data.stats.avgDeliveryTimeMinutes).toBeCloseTo(25, 0);
      expect(res.body.data.wallet.balance).toBe(700);
    });

    test("payout: below the minimum or above the balance is refused", async () => {
      const { rider, token } = await makeRider({ balance: 5000, revenue: 5000 });
      const bank = { bankCode: "058", accountNumber: "0123456789" };
      expect((await request(app).post("/api/riders/me/payouts").set(auth(token)).send({ ...bank, amount: 500 })).status).toBe(400);
      expect((await request(app).post("/api/riders/me/payouts").set(auth(token)).send({ ...bank, amount: 9000 })).status).toBe(400);
      expect((await Rider.findById(rider._id)).balance).toBe(5000);
    });

    test("payout moves money out of balance (revenue stays) and can't be doubled", async () => {
      const { rider, token } = await makeRider({ balance: 5000, revenue: 8000 });
      const bank = { bankCode: "058", accountNumber: "0123456789" };
      const results = await Promise.all([1, 2, 3].map(() => request(app).post("/api/riders/me/payouts").set(auth(token)).send({ ...bank, amount: 3000 })));
      expect(results.filter((r) => r.status === 201)).toHaveLength(1);
      const r = await Rider.findById(rider._id);
      expect(r.balance).toBe(2000);
      expect(r.revenue).toBe(8000);
    });

    test("a failed rider payout returns the money to the balance, once", async () => {
      const { rider, token } = await makeRider({ balance: 5000, revenue: 5000 });
      await request(app).post("/api/riders/me/payouts").set(auth(token)).send({ bankCode: "058", accountNumber: "0123456789", amount: 5000 });
      const payout = await Payout.findOne({ rider: rider._id });
      await settlePayout(payout, "failed", { reason: "x" });
      await settlePayout(payout, "failed", { reason: "x" });
      expect((await Rider.findById(rider._id)).balance).toBe(5000);
    });
  });

  // ---------------------------------------------------------------- waybills
  describe("waybills (the rider's public page)", () => {
    const points = {
      pickup: { address: "12 Ikot Ekpene Rd, Uyo", lat: 5.03, lng: 7.91 },
      dropoff: { address: "5 Aka Rd, Uyo", lat: 5.05, lng: 7.93, contactName: "Receiver", contactPhone: "08033334444" },
    };
    const sender = { name: "Client One", email: "client@example.com", phone: "08055556666" };
    const submit = (code, extra = {}) =>
      request(app)
        .post("/api/public/waybills")
        .send({ riderCode: code, sender, ...points, package: { description: "Documents", size: "small" }, ...extra });

    test("the public page shows the rider's details, and the phone only if they allow it", async () => {
      const { rider } = await makeRider({ rating: 4.6, numDeliveries: 12, avgDeliveryMinutes: 22 }, { name: "Ada Rider" });
      let res = await request(app).get(`/api/public/riders/${rider.publicCode.toLowerCase()}`);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ name: "Ada Rider", rating: 4.6, numDeliveries: 12, avgDeliveryMinutes: 22, isOnline: true });
      expect(res.body.data.phone).toBeNull();
      expect(JSON.stringify(res.body)).not.toMatch(/balance|revenue|email/);

      await Rider.updateOne({ _id: rider._id }, { showPhone: true });
      res = await request(app).get(`/api/public/riders/${rider.publicCode}`);
      expect(res.body.data.phone).toBeTruthy();
    });

    test("unapproved riders have no public page", async () => {
      const { rider } = await makeRider({ isApproved: false });
      expect((await request(app).get(`/api/public/riders/${rider.publicCode}`)).status).toBe(404);
    });

    test("submitting fixes the fee on the server and returns a Paystack reference", async () => {
      const { rider } = await makeRider();
      const res = await submit(rider.publicCode);
      expect(res.status).toBe(201);
      expect(res.body.data.waybillId).toMatch(/^WB-/);
      expect(res.body.data.fee).toBe(500 + 5 * 120); // 6 km from the mocked router
      expect(res.body.data.amountKobo).toBe(res.body.data.fee * 100);

      const w = await Waybill.findOne({ waybillId: res.body.data.waybillId });
      expect(w.status).toBe("awaiting_payment");
      expect(w.riderPayout).toBe(880);
    });

    test("a client can't set their own fee", async () => {
      const { rider } = await makeRider();
      const res = await submit(rider.publicCode, { fee: 1, amount: 1 });
      expect(res.body.data.fee).toBeGreaterThan(100);
    });

    test("an unpaid waybill can't be tracked", async () => {
      const { rider } = await makeRider();
      const { waybillId } = (await submit(rider.publicCode)).body.data;
      expect((await request(app).get(`/api/public/waybills/${waybillId}`)).status).toBe(404);
    });

    test("confirm checks with Paystack and rejects the wrong amount", async () => {
      const { rider } = await makeRider();
      const { waybillId, amountKobo } = (await submit(rider.publicCode)).body.data;

      paystack.verifyTransaction.mockResolvedValueOnce({ status: "success", currency: "NGN", amountKobo: amountKobo - 100 });
      expect((await request(app).post(`/api/public/waybills/${waybillId}/confirm`)).status).toBe(400);
      expect((await Waybill.findOne({ waybillId })).status).toBe("awaiting_payment");

      paystack.verifyTransaction.mockResolvedValueOnce({ status: "failed", currency: "NGN", amountKobo });
      expect((await request(app).post(`/api/public/waybills/${waybillId}/confirm`)).status).toBe(402);

      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo });
      const ok = await request(app).post(`/api/public/waybills/${waybillId}/confirm`);
      expect(ok.status).toBe(200);
      expect(ok.body.data.status).toBe("created");
    });

    test("confirming twice (browser + webhook) is safe", async () => {
      const { rider } = await makeRider();
      const { waybillId, amountKobo, reference } = (await submit(rider.publicCode)).body.data;
      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo });

      await Promise.all([1, 2, 3].map(() => request(app).post(`/api/public/waybills/${waybillId}/confirm`)));
      const w = await Waybill.findOne({ waybillId });
      expect(w.status).toBe("created");
      expect(w.statusHistory.filter((h) => h.status === "created")).toHaveLength(1);

      const body = JSON.stringify({ event: "charge.success", data: { reference, status: "success", amount: amountKobo, currency: "NGN" } });
      const sig = crypto.createHmac("sha512", process.env.PAYSTACK_SECRET_KEY).update(body).digest("hex");
      const hook = await request(app).post("/api/paystack").set("Content-Type", "application/json").set("x-paystack-signature", sig).send(body);
      expect(hook.status).toBe(200);
      expect((await Waybill.findOne({ waybillId })).statusHistory.filter((h) => h.status === "created")).toHaveLength(1);
    });

    test("the webhook alone confirms a waybill if the client never comes back", async () => {
      const { rider } = await makeRider();
      const { waybillId, amountKobo, reference } = (await submit(rider.publicCode)).body.data;
      const body = JSON.stringify({ event: "charge.success", data: { reference, status: "success", amount: amountKobo, currency: "NGN" } });
      const sig = crypto.createHmac("sha512", process.env.PAYSTACK_SECRET_KEY).update(body).digest("hex");
      await request(app).post("/api/paystack").set("Content-Type", "application/json").set("x-paystack-signature", sig).send(body);
      expect((await Waybill.findOne({ waybillId })).status).toBe("created");
    });

    async function paidWaybill(rider) {
      const { waybillId, amountKobo } = (await submit(rider.publicCode)).body.data;
      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo });
      await request(app).post(`/api/public/waybills/${waybillId}/confirm`);
      return waybillId;
    }

    test("tracking shows the status without exposing the receiver's phone", async () => {
      const { rider } = await makeRider({}, { name: "Ada Rider" });
      const waybillId = await paidWaybill(rider);
      const res = await request(app).get(`/api/public/waybills/${waybillId.toLowerCase()}`);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ waybillId, status: "created", paymentStatus: "paid" });
      expect(res.body.data.rider.name).toBe("Ada Rider");
      expect(JSON.stringify(res.body)).not.toContain("08033334444");
    });

    test("the rider sees it, moves it along, gets paid and is rated", async () => {
      const { rider, token } = await makeRider();
      const waybillId = await paidWaybill(rider);

      const list = await request(app).get("/api/riders/me/waybills").set(auth(token));
      expect(list.body.data.map((w) => w.waybillId)).toContain(waybillId);

      const step = (status) => request(app).patch(`/api/riders/me/waybills/${waybillId}/status`).set(auth(token)).send({ status });
      expect((await step("delivered")).status).toBe(400); // can't skip
      expect((await step("picked_up")).status).toBe(200);
      expect((await step("in_transit")).status).toBe(200);
      await Waybill.updateOne({ waybillId }, { pickedUpAt: new Date(Date.now() - 18 * 60000) });
      const done = await step("delivered");
      expect(done.status).toBe(200);
      expect(done.body.data.deliveryMinutes).toBeCloseTo(18, 0);

      const r = await Rider.findById(rider._id);
      expect(r.revenue).toBe(880);
      expect(r.balance).toBe(880);
      expect(r.numDeliveries).toBe(1);
      expect(r.avgDeliveryMinutes).toBeCloseTo(18, 0);

      await step("delivered"); // a repeat does nothing
      expect((await Rider.findById(rider._id)).revenue).toBe(880);
    });

    test("another rider can't touch the waybill", async () => {
      const a = await makeRider();
      const b = await makeRider();
      const waybillId = await paidWaybill(a.rider);
      const res = await request(app).patch(`/api/riders/me/waybills/${waybillId}/status`).set(auth(b.token)).send({ status: "picked_up" });
      expect(res.status).toBe(404);
    });

    test("a rider who cancels a paid waybill flags it for refund", async () => {
      const { rider, token } = await makeRider();
      const waybillId = await paidWaybill(rider);
      await request(app).patch(`/api/riders/me/waybills/${waybillId}/status`).set(auth(token)).send({ status: "cancelled" });
      const w = await Waybill.findOne({ waybillId });
      expect(w.status).toBe("cancelled");
      expect(w.refundDue).toBe(true);
      expect((await Rider.findById(rider._id)).revenue).toBe(0);
    });

    test("a rider who turns waybills off can't be booked", async () => {
      const { rider, token } = await makeRider();
      await request(app).patch("/api/riders/me/page").set(auth(token)).send({ acceptingWaybills: false });
      expect((await submit(rider.publicCode)).status).toBe(409);
    });

    test("pickup and drop-off must be pinned on the map", async () => {
      const { rider } = await makeRider();
      const res = await submit(rider.publicCode, { pickup: { address: "somewhere" } });
      expect(res.status).toBe(400);
    });

    test("a rider only sees their own waybills", async () => {
      const a = await makeRider();
      const b = await makeRider();
      await paidWaybill(a.rider);
      const res = await request(app).get("/api/riders/me/waybills").set(auth(b.token));
      expect(res.body.data).toHaveLength(0);
    });
  });

  // --------------------------------------------------------- role protection
  describe("roles", () => {
    test("a customer can't use rider or admin endpoints", async () => {
      const { token } = await makeUser();
      expect((await request(app).get("/api/riders/me").set(auth(token))).status).toBe(403);
      expect((await request(app).get("/api/admin/stats").set(auth(token))).status).toBe(403);
      expect((await request(app).get("/api/transactions").set(auth(token))).status).toBe(403);
    });

    test("NoSQL operators in a login body don't bypass the password check", async () => {
      await makeUser({ email: "victim@example.com" });
      const res = await request(app).post("/api/auth/login").send({ email: { $ne: null }, password: { $ne: null } });
      expect(res.status).toBe(401);
    });
  });
});
