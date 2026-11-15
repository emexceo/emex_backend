// Stock control, billboard promotions and shared-cart ("pay for me") links,
// against a real MongoDB. Paystack is mocked: nothing here touches the network.
const request = require("supertest");
const crypto = require("crypto");

jest.mock("../src/utils/sendEmail", () => jest.fn().mockResolvedValue({}));
jest.mock("../src/services/paystackService", () => ({
  verifyTransaction: jest.fn(),
  isValidWebhookSignature: jest.requireActual("../src/services/paystackService").isValidWebhookSignature,
}));
jest.mock("../src/utils/geo", () => ({
  ...jest.requireActual("../src/utils/geo"),
  getRoadDistanceKm: jest.fn().mockResolvedValue({ distanceKm: 6, durationMin: 12, isRoadDistance: true }),
}));

const db = require("./helpers/db");
const { makeUser, makeVendorWithItem } = require("./helpers/factory");
const paystack = require("../src/services/paystackService");
const app = require("../src/app");
const MenuItem = require("../src/models/MenuItem");
const Order = require("../src/models/Order");
const Promotion = require("../src/models/Promotion");
const SharedCart = require("../src/models/SharedCart");
const Transaction = require("../src/models/Transaction");
const Service = require("../src/models/Service");

const describeDb = db.dbTestsEnabled ? describe : describe.skip;
const auth = (token) => ({ Authorization: `Bearer ${token}` });

describeDb("storefront features", () => {
  beforeAll(db.connect, 120000);
  afterAll(db.disconnect);
  beforeEach(async () => {
    await db.clear();
    jest.clearAllMocks();
  });

  const pickup = (vendor, item, quantity = 1) => ({
    vendorId: String(vendor._id),
    orderType: "pickup",
    items: [{ menuItemId: String(item._id), quantity }],
  });

  // Quotes and places a Paystack-paid pickup order.
  async function placeOrder(token, vendor, item, quantity = 1) {
    const quote = (await request(app).post("/api/orders/quote").set(auth(token)).send(pickup(vendor, item, quantity))).body.data;
    paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: quote.payable * 100 });
    return request(app)
      .post("/api/orders")
      .set(auth(token))
      .send({ ...pickup(vendor, item, quantity), quoteToken: quote.quoteToken, payment: { provider: "paystack", reference: `ref-${crypto.randomUUID()}` } });
  }

  // ------------------------------------------------------------------- stock
  describe("stock", () => {
    test("the public menu shows sold-out items as out of stock and never leaks the count", async () => {
      const { vendor, item } = await makeVendorWithItem();
      await MenuItem.updateOne({ _id: item._id }, { trackStock: true, stock: 3, lowStockThreshold: 5 });
      const sold = await MenuItem.create({ vendor: vendor._id, name: "Moi moi", price: 500, soldOut: true });

      const res = await request(app).get(`/api/menu/vendor/${vendor._id}`);
      const byName = Object.fromEntries(res.body.data.map((i) => [i.name, i]));
      expect(byName.Jollof).toMatchObject({ inStock: true, lowStock: true, stockLeft: 3 });
      expect(byName.Jollof.stock).toBeUndefined();
      expect(byName["Moi moi"]).toMatchObject({ inStock: false });
      expect(String(sold._id)).toBe(byName["Moi moi"]._id);
    });

    test("a vendor sets, adds to and removes stock; a change never goes below zero", async () => {
      const { token, item } = await makeVendorWithItem();
      const patch = (body) => request(app).patch(`/api/menu/${item._id}/stock`).set(auth(token)).send(body);

      let res = await patch({ trackStock: true, stock: 10 });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ trackStock: true, stock: 10, inStock: true });

      res = await patch({ delta: -4 });
      expect(res.body.data.stock).toBe(6);
      res = await patch({ delta: -100 });
      expect(res.body.data).toMatchObject({ stock: 0, inStock: false });

      res = await patch({ stock: 2, delta: 1 });
      expect(res.status).toBe(400);
      res = await patch({ stock: -1 });
      expect(res.status).toBe(400);

      const mine = await request(app).get("/api/menu/mine").set(auth(token));
      expect(mine.body.data[0].stock).toBe(0);
    });

    test("another vendor can't touch my stock", async () => {
      const { item } = await makeVendorWithItem();
      const other = await makeVendorWithItem();
      const res = await request(app).patch(`/api/menu/${item._id}/stock`).set(auth(other.token)).send({ stock: 99 });
      expect(res.status).toBe(404);
    });

    test("a sold-out item can't be quoted or ordered", async () => {
      const { vendor, item } = await makeVendorWithItem();
      const { token } = await makeUser();
      await MenuItem.updateOne({ _id: item._id }, { soldOut: true });
      const res = await request(app).post("/api/orders/quote").set(auth(token)).send(pickup(vendor, item));
      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/out of stock/i);
    });

    test("an order takes stock, the item sells out at zero, and cancelling puts it back once", async () => {
      const { vendor, item, token: vendorToken } = await makeVendorWithItem();
      const { token } = await makeUser();
      await MenuItem.updateOne({ _id: item._id }, { trackStock: true, stock: 2 });

      const tooMany = await request(app).post("/api/orders/quote").set(auth(token)).send(pickup(vendor, item, 3));
      expect(tooMany.status).toBe(409);
      expect(tooMany.body.message).toMatch(/only 2/i);

      const placed = await placeOrder(token, vendor, item, 2);
      expect(placed.status).toBe(201);
      expect((await MenuItem.findById(item._id)).stock).toBe(0);

      const again = await request(app).post("/api/orders/quote").set(auth(token)).send(pickup(vendor, item));
      expect(again.status).toBe(409);

      const orderId = placed.body.data._id;
      const cancel = () =>
        request(app).patch(`/api/orders/${orderId}/status`).set(auth(vendorToken)).send({ status: "cancelled" });
      expect((await cancel()).status).toBe(200);
      expect((await MenuItem.findById(item._id)).stock).toBe(2);
      await cancel();
      expect((await MenuItem.findById(item._id)).stock).toBe(2); // not restored twice
    });

    test("two buyers can't both take the last unit", async () => {
      const { item } = await makeVendorWithItem();
      await MenuItem.updateOne({ _id: item._id }, { trackStock: true, stock: 1 });
      const results = await Promise.allSettled(
        [1, 2, 3, 4].map(() => MenuItem.reserveStock([{ menuItem: item._id, quantity: 1 }])),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect((await MenuItem.findById(item._id)).stock).toBe(0);
    });

    test("an item that sold out before checkout is refused before any payment is taken", async () => {
      const { vendor, item } = await makeVendorWithItem();
      const { token } = await makeUser();
      await MenuItem.updateOne({ _id: item._id }, { trackStock: true, stock: 1 });
      const quote = (await request(app).post("/api/orders/quote").set(auth(token)).send(pickup(vendor, item))).body.data;
      await MenuItem.updateOne({ _id: item._id }, { stock: 0 });

      const res = await request(app)
        .post("/api/orders")
        .set(auth(token))
        .send({ ...pickup(vendor, item), quoteToken: quote.quoteToken, payment: { provider: "paystack", reference: "ref-early-1" } });
      expect(res.status).toBe(409);
      expect(paystack.verifyTransaction).not.toHaveBeenCalled();
      expect(await Order.countDocuments({})).toBe(0);
    });

    test("stock that runs out while the customer is paying flags the payment for refund", async () => {
      const { vendor, item } = await makeVendorWithItem();
      const { token } = await makeUser();
      await MenuItem.updateOne({ _id: item._id }, { trackStock: true, stock: 1 });
      const quote = (await request(app).post("/api/orders/quote").set(auth(token)).send(pickup(vendor, item))).body.data;

      // Someone else buys the last unit in the moment between the stock check and the charge being confirmed.
      paystack.verifyTransaction.mockImplementation(async () => {
        await MenuItem.updateOne({ _id: item._id }, { stock: 0 });
        return { status: "success", currency: "NGN", amountKobo: quote.payable * 100 };
      });
      const res = await request(app)
        .post("/api/orders")
        .set(auth(token))
        .send({ ...pickup(vendor, item), quoteToken: quote.quoteToken, payment: { provider: "paystack", reference: "ref-late-1" } });
      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/refunded/i);
      expect(await Order.countDocuments({})).toBe(0);
      expect((await Transaction.findOne({ reference: "ref-late-1" })).metadata.refundDue).toBe(true);
    });

    test("an unavailable service can't be booked but stays listed", async () => {
      const { vendor, token } = await makeVendorWithItem();
      const svc = await Service.create({ vendor: vendor._id, name: "Haircut", price: 3000, durationMinutes: 30, soldOut: true });
      const list = await request(app).get(`/api/services/vendor/${vendor._id}`);
      expect(list.body.data[0]).toMatchObject({ name: "Haircut", bookable: false });
      expect(token).toBeTruthy();
      expect(String(svc._id)).toBe(list.body.data[0]._id);
    });
  });

  // ---------------------------------------------------------------- billboard
  describe("billboard promotions", () => {
    const buy = (token, extra = {}) =>
      request(app).post("/api/promotions").set(auth(token)).send({ planId: "d7", headline: "Hot jollof, fast", tagline: "Order now", ...extra });

    test("the price comes from the server's plan list, never the client", async () => {
      const { token } = await makeVendorWithItem();
      const res = await buy(token, { amount: 1, priceNgn: 1 });
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ amount: 6000, amountKobo: 600000 });
      expect(res.body.data.reference).toMatch(/^EMXPR-/);
      expect((await buy(token, { planId: "free" })).status).toBe(400);
    });

    test("an unpaid slide is not on the billboard; paying puts it there", async () => {
      const { token } = await makeVendorWithItem();
      const created = (await buy(token)).body.data;
      expect((await request(app).get("/api/promotions/billboard")).body.data.slides).toHaveLength(0);

      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: created.amountKobo });
      const confirmed = await request(app).post(`/api/promotions/${created.id}/confirm`).set(auth(token));
      expect(confirmed.status).toBe(200);
      expect(confirmed.body.data.phase).toBe("running");

      const board = (await request(app).get("/api/promotions/billboard")).body.data;
      expect(board.slides).toHaveLength(1);
      expect(board.slides[0]).toMatchObject({ headline: "Hot jollof, fast", sponsored: true });
      expect(board.intervalMs).toBeGreaterThan(0);

      const txn = await Transaction.findOne({ reference: created.reference });
      expect(txn).toMatchObject({ type: "promotion_payment", amount: 6000 });
    });

    test("paying the wrong amount doesn't switch it on", async () => {
      const { token } = await makeVendorWithItem();
      const created = (await buy(token)).body.data;
      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: 100 });
      const res = await request(app).post(`/api/promotions/${created.id}/confirm`).set(auth(token));
      expect(res.status).toBe(400);
      expect((await Promotion.findById(created.id)).status).toBe("awaiting_payment");
    });

    test("confirming twice (browser + webhook) is safe", async () => {
      const { token } = await makeVendorWithItem();
      const created = (await buy(token)).body.data;
      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: created.amountKobo });
      await request(app).post(`/api/promotions/${created.id}/confirm`).set(auth(token));
      const first = await Promotion.findById(created.id);

      const body = JSON.stringify({ event: "charge.success", data: { reference: created.reference, status: "success", amount: created.amountKobo, currency: "NGN" } });
      const sig = crypto.createHmac("sha512", process.env.PAYSTACK_SECRET_KEY).update(body).digest("hex");
      const hook = await request(app).post("/api/paystack").set("Content-Type", "application/json").set("x-paystack-signature", sig).send(body);
      expect(hook.status).toBe(200);
      const after = await Promotion.findById(created.id);
      expect(after.endsAt.getTime()).toBe(first.endsAt.getTime());
      expect(await Transaction.countDocuments({ reference: created.reference })).toBe(1);
    });

    test("the webhook alone switches a slide on if the store never comes back", async () => {
      const { token } = await makeVendorWithItem();
      const created = (await buy(token)).body.data;
      const body = JSON.stringify({ event: "charge.success", data: { reference: created.reference, status: "success", amount: created.amountKobo, currency: "NGN" } });
      const sig = crypto.createHmac("sha512", process.env.PAYSTACK_SECRET_KEY).update(body).digest("hex");
      await request(app).post("/api/paystack").set("Content-Type", "application/json").set("x-paystack-signature", sig).send(body);
      expect((await Promotion.findById(created.id)).status).toBe("paid");
    });

    test("every paid store shows up, ended and disabled slides don't, and a repeat buy queues after the first", async () => {
      const a = await makeVendorWithItem();
      const b = await makeVendorWithItem();
      const pay = async (token) => {
        const c = (await buy(token)).body.data;
        paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: c.amountKobo });
        await request(app).post(`/api/promotions/${c.id}/confirm`).set(auth(token));
        return c.id;
      };
      const idA = await pay(a.token);
      const idB = await pay(b.token);
      expect((await request(app).get("/api/promotions/billboard")).body.data.slides).toHaveLength(2);

      const idA2 = await pay(a.token); // same store again: starts when its first one ends
      const first = await Promotion.findById(idA);
      const second = await Promotion.findById(idA2);
      expect(second.startsAt.getTime()).toBe(first.endsAt.getTime());
      expect((await request(app).get("/api/promotions/billboard")).body.data.slides).toHaveLength(2);

      await Promotion.updateOne({ _id: idB }, { endsAt: new Date(Date.now() - 1000) });
      const slides = (await request(app).get("/api/promotions/billboard")).body.data.slides;
      expect(slides.map((s) => s.id)).toEqual([idA]);

      const mine = await request(app).get("/api/promotions/mine").set(auth(a.token));
      expect(mine.body.data.map((p) => p.phase).sort()).toEqual(["running", "scheduled"]);
    });

    test("clicks and views are counted only for live slides", async () => {
      const { token } = await makeVendorWithItem();
      const created = (await buy(token)).body.data;
      await request(app).post(`/api/promotions/${created.id}/click`);
      expect((await Promotion.findById(created.id)).clicks).toBe(0);

      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: created.amountKobo });
      await request(app).post(`/api/promotions/${created.id}/confirm`).set(auth(token));
      await request(app).post(`/api/promotions/${created.id}/click`);
      await request(app).post(`/api/promotions/${created.id}/view`);
      expect(await Promotion.findById(created.id)).toMatchObject({ clicks: 1, views: 1 });
    });

    test("a store that isn't verified can't buy a slide, and a customer can't either", async () => {
      const { vendor, token } = await makeVendorWithItem();
      await vendor.constructor.updateOne({ _id: vendor._id }, { isApproved: false });
      expect((await buy(token)).status).toBe(403);
      const { token: customer } = await makeUser();
      expect((await buy(customer)).status).toBe(403);
    });

    test("a store can drop an unpaid slide but not a paid one, and only its own", async () => {
      const a = await makeVendorWithItem();
      const b = await makeVendorWithItem();
      const created = (await buy(a.token)).body.data;
      expect((await request(app).delete(`/api/promotions/${created.id}`).set(auth(b.token))).status).toBe(404);
      expect((await request(app).delete(`/api/promotions/${created.id}`).set(auth(a.token))).status).toBe(200);

      const paid = (await buy(a.token)).body.data;
      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: paid.amountKobo });
      await request(app).post(`/api/promotions/${paid.id}/confirm`).set(auth(a.token));
      expect((await request(app).delete(`/api/promotions/${paid.id}`).set(auth(a.token))).status).toBe(409);
    });

    test("an admin can feature a client and take any slide down", async () => {
      const { user: admin, token } = await makeUser({ role: "superadmin" });
      expect(admin).toBeTruthy();
      const { vendor } = await makeVendorWithItem();
      const res = await request(app)
        .post("/api/admin/promotions/featured")
        .set(auth(token))
        .send({ headline: "Featured kitchen", vendorId: String(vendor._id), days: 5 });
      expect(res.status).toBe(201);
      expect((await request(app).get("/api/promotions/billboard")).body.data.slides[0]).toMatchObject({
        headline: "Featured kitchen",
        sponsored: false,
        link: `/store/${vendor._id}`,
      });
      const off = await request(app).patch(`/api/admin/promotions/${res.body.data.id}`).set(auth(token)).send({ disabled: true });
      expect(off.status).toBe(200);
      expect((await request(app).get("/api/promotions/billboard")).body.data.slides).toHaveLength(0);

      const { token: customer } = await makeUser();
      const denied = await request(app).post("/api/admin/promotions/featured").set(auth(customer)).send({ headline: "x" });
      expect(denied.status).toBe(403);
    });
  });

  // -------------------------------------------------------------- shared cart
  describe("shared carts", () => {
    const share = (token, vendor, item, extra = {}) =>
      request(app).post("/api/shared-carts").set(auth(token)).send({ ...pickup(vendor, item, 2), note: "Lunch on you? 🙏", ...extra });
    const pay = (code, body = { name: "Ada Obi", email: "ada@example.com" }) =>
      request(app).post(`/api/shared-carts/public/${code}/pay`).send(body);
    const confirm = (code, reference) => request(app).post(`/api/shared-carts/public/${code}/confirm`).send({ reference });

    async function sharedAndInitiated() {
      const v = await makeVendorWithItem();
      const owner = await makeUser({ name: "Tolu Bello" });
      const created = (await share(owner.token, v.vendor, v.item)).body.data;
      const init = (await pay(created.code)).body.data;
      return { ...v, owner, code: created.code, init };
    }

    test("the owner shares a cart and whoever has the link sees it, without account details", async () => {
      const v = await makeVendorWithItem(2000);
      const owner = await makeUser({ name: "Tolu Bello" });
      const res = await share(owner.token, v.vendor, v.item);
      expect(res.status).toBe(201);
      expect(res.body.data.code).toMatch(/^[A-Z0-9]{12}$/);

      const view = await request(app).get(`/api/shared-carts/public/${res.body.data.code}`);
      expect(view.status).toBe(200);
      expect(view.body.data).toMatchObject({
        status: "open",
        ownerName: "Tolu",
        vendorName: "Test Kitchen",
        note: "Lunch on you? 🙏",
        orderType: "pickup",
      });
      expect(view.body.data.lines[0]).toMatchObject({ name: "Jollof", quantity: 2, subtotal: 4000 });
      const text = JSON.stringify(view.body);
      expect(text).not.toContain("Bello");
      expect(text).not.toContain(owner.user.email);
    });

    test("an unknown code is a plain 404 and only customers can share", async () => {
      expect((await request(app).get("/api/shared-carts/public/NOPE00000000")).status).toBe(404);
      const v = await makeVendorWithItem();
      expect((await share(v.token, v.vendor, v.item)).status).toBe(403);
      const noAuth = await request(app).post("/api/shared-carts").send(pickup(v.vendor, v.item));
      expect(noAuth.status).toBe(401);
    });

    test("sold-out items and closed stores can't be shared", async () => {
      const v = await makeVendorWithItem();
      const owner = await makeUser();
      await MenuItem.updateOne({ _id: v.item._id }, { soldOut: true });
      expect((await share(owner.token, v.vendor, v.item)).status).toBe(409);
      await MenuItem.updateOne({ _id: v.item._id }, { soldOut: false });
      await v.vendor.constructor.updateOne({ _id: v.vendor._id }, { isOpen: false });
      expect((await share(owner.token, v.vendor, v.item)).status).toBe(400);
    });

    test("a friend pays: the order and the payment both belong to the person who ordered", async () => {
      const { owner, code, init, vendor, item } = await sharedAndInitiated();
      expect(init.amountKobo).toBeGreaterThan(0);
      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: init.amountKobo });

      const done = await confirm(code, init.reference);
      expect(done.status).toBe(200);
      expect(done.body.data).toMatchObject({ status: "paid", paidBy: "Ada Obi" });

      const order = await Order.findOne({});
      expect(String(order.customer)).toBe(String(owner.user._id));
      expect(String(order.vendor)).toBe(String(vendor._id));
      expect(order.paidBy.name).toBe("Ada Obi");
      expect(order.payment).toMatchObject({ method: "paystack", status: "paid", reference: init.reference });
      expect(order.items[0].quantity).toBe(2);

      const txn = await Transaction.findOne({ reference: init.reference });
      expect(String(txn.user)).toBe(String(owner.user._id));
      expect(String(txn.order)).toBe(String(order._id));
      expect(txn.description).toMatch(/Ada Obi/);

      // The owner can open and track it like any order of theirs.
      const mine = await request(app).get(`/api/orders/${order._id}`).set(auth(owner.token));
      expect(mine.status).toBe(200);
      const status = await request(app).get(`/api/shared-carts/${code}/status`).set(auth(owner.token));
      expect(status.body.data).toMatchObject({ status: "paid", orderId: String(order._id) });
      expect(item).toBeTruthy();
    });

    test("confirming twice, and the webhook after the browser, makes one order", async () => {
      const { code, init } = await sharedAndInitiated();
      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: init.amountKobo });
      await confirm(code, init.reference);
      await confirm(code, init.reference);

      const body = JSON.stringify({ event: "charge.success", data: { reference: init.reference, status: "success", amount: init.amountKobo, currency: "NGN" } });
      const sig = crypto.createHmac("sha512", process.env.PAYSTACK_SECRET_KEY).update(body).digest("hex");
      const hook = await request(app).post("/api/paystack").set("Content-Type", "application/json").set("x-paystack-signature", sig).send(body);
      expect(hook.status).toBe(200);
      expect(await Order.countDocuments({})).toBe(1);
      expect(await Transaction.countDocuments({ reference: init.reference })).toBe(1);
    });

    test("the webhook alone creates the order if the payer closes the tab", async () => {
      const { owner, init } = await sharedAndInitiated();
      const body = JSON.stringify({ event: "charge.success", data: { reference: init.reference, status: "success", amount: init.amountKobo, currency: "NGN" } });
      const sig = crypto.createHmac("sha512", process.env.PAYSTACK_SECRET_KEY).update(body).digest("hex");
      await request(app).post("/api/paystack").set("Content-Type", "application/json").set("x-paystack-signature", sig).send(body);
      const order = await Order.findOne({});
      expect(String(order.customer)).toBe(String(owner.user._id));
    });

    test("racing confirms still make exactly one order and take stock once", async () => {
      const { code, init, item } = await sharedAndInitiated();
      await MenuItem.updateOne({ _id: item._id }, { trackStock: true, stock: 5 });
      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: init.amountKobo });
      await Promise.all([1, 2, 3].map(() => confirm(code, init.reference)));
      expect(await Order.countDocuments({})).toBe(1);
      expect((await MenuItem.findById(item._id)).stock).toBe(3);
    });

    test("a wrong amount, or a reference from another cart, creates nothing", async () => {
      const { code, init } = await sharedAndInitiated();
      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: 100 });
      expect((await confirm(code, init.reference)).status).toBe(400);
      expect((await confirm(code, "EMXSC-notmine")).status).toBe(400);
      expect(await Order.countDocuments({})).toBe(0);
      expect((await SharedCart.findOne({ code })).status).toBe("open");
    });

    test("a payer must give a name and a real email", async () => {
      const v = await makeVendorWithItem();
      const owner = await makeUser();
      const { code } = (await share(owner.token, v.vendor, v.item)).body.data;
      expect((await pay(code, { name: "", email: "a@b.co" })).status).toBe(400);
      expect((await pay(code, { name: "Ada", email: "nope" })).status).toBe(400);
    });

    test("an item that sells out before payment blocks paying; one that sells out during payment is parked for refund", async () => {
      const v = await makeVendorWithItem();
      const owner = await makeUser();
      const { code } = (await share(owner.token, v.vendor, v.item)).body.data;
      await MenuItem.updateOne({ _id: v.item._id }, { soldOut: true });
      const blocked = await pay(code);
      expect(blocked.status).toBe(409);
      expect(blocked.body.message).toMatch(/out of stock/i);

      await MenuItem.updateOne({ _id: v.item._id }, { soldOut: false });
      const init = (await pay(code)).body.data;
      await MenuItem.updateOne({ _id: v.item._id }, { soldOut: true }); // sells out while the friend is paying
      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: init.amountKobo });
      const res = await confirm(code, init.reference);
      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/refunded/i);
      expect(await Order.countDocuments({})).toBe(0);
      expect((await SharedCart.findOne({ code })).status).toBe("needs_review");
      const txn = await Transaction.findOne({ reference: init.reference });
      expect(txn.metadata.refundDue).toBe(true);
      expect(String(txn.user)).toBe(String(owner.user._id));
    });

    test("a price change after sharing stops the payment", async () => {
      const v = await makeVendorWithItem(2000);
      const owner = await makeUser();
      const { code } = (await share(owner.token, v.vendor, v.item)).body.data;
      await MenuItem.updateOne({ _id: v.item._id }, { price: 2500 });
      const res = await pay(code);
      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/prices/i);
    });

    test("cancelling closes the link; an expired link can't be paid; a paid one can't be paid twice", async () => {
      const v = await makeVendorWithItem();
      const owner = await makeUser();
      const other = await makeUser();
      const { code } = (await share(owner.token, v.vendor, v.item)).body.data;

      expect((await request(app).post(`/api/shared-carts/${code}/cancel`).set(auth(other.token))).status).toBe(404);
      expect((await request(app).post(`/api/shared-carts/${code}/cancel`).set(auth(owner.token))).status).toBe(200);
      expect((await pay(code)).status).toBe(409);

      const second = (await share(owner.token, v.vendor, v.item)).body.data;
      await SharedCart.updateOne({ code: second.code }, { expiresAt: new Date(Date.now() - 1000) });
      expect((await request(app).get(`/api/shared-carts/public/${second.code}`)).body.data.status).toBe("expired");
      expect((await pay(second.code)).status).toBe(410);

      const third = (await share(owner.token, v.vendor, v.item)).body.data;
      const init = (await pay(third.code)).body.data;
      paystack.verifyTransaction.mockResolvedValue({ status: "success", currency: "NGN", amountKobo: init.amountKobo });
      await confirm(third.code, init.reference);
      expect((await pay(third.code)).status).toBe(409);
    });

    test("the owner can't cancel while someone is mid-payment", async () => {
      const { owner, code } = await sharedAndInitiated();
      const res = await request(app).post(`/api/shared-carts/${code}/cancel`).set(auth(owner.token));
      expect(res.status).toBe(409);
    });

    test("the owner's list shows only their own open links", async () => {
      const v = await makeVendorWithItem();
      const a = await makeUser();
      const b = await makeUser();
      await share(a.token, v.vendor, v.item);
      await share(b.token, v.vendor, v.item);
      const res = await request(app).get("/api/shared-carts/mine?status=open").set(auth(a.token));
      expect(res.body.data).toHaveLength(1);
    });

    test("delivery carts keep the owner's address and fees fixed", async () => {
      const v = await makeVendorWithItem();
      const owner = await makeUser();
      const res = await request(app)
        .post("/api/shared-carts")
        .set(auth(owner.token))
        .send({
          vendorId: String(v.vendor._id),
          orderType: "delivery",
          items: [{ menuItemId: String(v.item._id), quantity: 1 }],
          deliveryAddress: { address: "12 Ikot Ekpene Rd, Uyo", coords: { lat: 5.04, lng: 7.92 } },
        });
      expect(res.status).toBe(201);
      const cart = await SharedCart.findOne({ code: res.body.data.code });
      expect(cart.pricing.deliveryFee).toBeGreaterThan(0);
      expect(cart.deliveryAddress.address).toBe("12 Ikot Ekpene Rd, Uyo");

      // The friend never sees the address.
      const view = await request(app).get(`/api/shared-carts/public/${cart.code}`);
      expect(JSON.stringify(view.body)).not.toContain("Ikot Ekpene");

      const missing = await request(app)
        .post("/api/shared-carts")
        .set(auth(owner.token))
        .send({ vendorId: String(v.vendor._id), orderType: "delivery", items: [{ menuItemId: String(v.item._id), quantity: 1 }] });
      expect(missing.status).toBe(400);
    });
  });
});
