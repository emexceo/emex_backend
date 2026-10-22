const cfg = require("../src/config/business");
const { ratingFromAverage, deliveryMinutes } = require("../src/utils/rating");
const { pointsToNaira, maxPointsForOrder } = require("../src/utils/points");
const {
  calculateDeliveryFee,
  calculateServiceFee,
  calculateWaybillFee,
  riderEarning,
} = require("../src/utils/fee");
const codes = require("../src/utils/codes");
const { clean } = require("../src/utils/sanitize");
const { cartHash, signQuote, readQuote } = require("../src/controllers/orderController");
const Order = require("../src/models/Order");
const Rider = require("../src/models/Rider");
const Waybill = require("../src/models/Waybill");

describe("referral rules", () => {
  test("defaults: 2 points per referral, 1 point = ₦50, ₦3000 minimum", () => {
    expect(cfg.POINTS_PER_REFERRAL).toBe(2);
    expect(cfg.NAIRA_PER_POINT).toBe(50);
    expect(cfg.MIN_POINTS_WITHDRAWAL_NGN).toBe(3000);
  });

  test("points convert to naira", () => {
    expect(pointsToNaira(2)).toBe(100);
    expect(pointsToNaira(60)).toBe(3000);
  });

  test("points that can be spent on an order never exceed the balance or what the order needs", () => {
    expect(maxPointsForOrder(100, 2600)).toBe(52); // 52 * 50 = 2600
    expect(maxPointsForOrder(10, 2600)).toBe(10); // limited by balance
    expect(maxPointsForOrder(100, 120)).toBe(3); // whole points: rounds up so points can cover the whole order
    expect(maxPointsForOrder(2, 120)).toBe(2); // ...but never beyond the balance
    expect(maxPointsForOrder(0, 2600)).toBe(0);
    expect(maxPointsForOrder(5, 0)).toBe(0);
    expect(maxPointsForOrder(-3, 1000)).toBe(0);
  });
});

describe("rider rating from average delivery time", () => {
  test("fast is 5, slow is 1, linear between", () => {
    expect(ratingFromAverage(10)).toBe(5);
    expect(ratingFromAverage(15)).toBe(5);
    expect(ratingFromAverage(60)).toBe(1);
    expect(ratingFromAverage(120)).toBe(1);
    expect(ratingFromAverage(37.5)).toBe(3);
  });

  test("never goes up as delivery time goes up", () => {
    let prev = 6;
    for (let m = 0; m <= 90; m += 5) {
      const r = ratingFromAverage(m);
      expect(r).toBeLessThanOrEqual(prev);
      prev = r;
    }
  });

  test("a rider with few deliveries is pulled toward the neutral prior", () => {
    expect(ratingFromAverage(10, 1)).toBeLessThan(5);
    expect(ratingFromAverage(10, 1)).toBeGreaterThan(4);
    expect(ratingFromAverage(10, 3)).toBe(5);
  });

  test("no data means no rating", () => {
    expect(ratingFromAverage(null)).toBe(0);
    expect(ratingFromAverage(NaN)).toBe(0);
    expect(ratingFromAverage(-5)).toBe(0);
    expect(ratingFromAverage(20, 0)).toBe(0);
  });

  test("delivery minutes come from pickup to delivery and ignore bad data", () => {
    const t = new Date("2026-01-01T10:00:00Z");
    expect(deliveryMinutes(t, new Date("2026-01-01T10:25:00Z"))).toBe(25);
    expect(deliveryMinutes(null, t)).toBeNull();
    expect(deliveryMinutes(t, new Date("2026-01-01T09:00:00Z"))).toBeNull(); // negative
    expect(deliveryMinutes(t, new Date("2026-01-01T20:00:00Z"))).toBeNull(); // over the cap
  });
});

describe("fees", () => {
  test("delivery fee follows the client's rules", () => {
    expect(calculateDeliveryFee({ orderType: "pickup", distanceKm: 5 })).toBe(0);
    expect(calculateDeliveryFee({ orderType: "delivery", distanceKm: 0.5 })).toBe(400);
    expect(calculateDeliveryFee({ orderType: "delivery", distanceKm: 6 })).toBe(1000); // 400 + 5km * 120
    expect(calculateDeliveryFee({ orderType: "delivery", distanceKm: 500 })).toBe(3000); // capped
  });

  test("service fee scales with items and is capped", () => {
    expect(calculateServiceFee({ itemsTotal: 2000, itemCount: 2 })).toBe(160); // 100 + 40 + 20
    expect(calculateServiceFee({ itemsTotal: 1_000_000, itemCount: 1 })).toBe(800);
  });

  test("waybill fee grows with distance and size and is capped", () => {
    const small = calculateWaybillFee({ distanceKm: 5, size: "small" });
    const large = calculateWaybillFee({ distanceKm: 5, size: "large" });
    expect(small).toBe(500 + 4 * 120);
    expect(large).toBe(small + 800);
    expect(calculateWaybillFee({ distanceKm: 0.2 })).toBe(500);
    expect(calculateWaybillFee({ distanceKm: 10_000, size: "large" })).toBe(cfg.WAYBILL_MAX_FEE);
  });

  test("rider keeps their share of a fee", () => {
    expect(riderEarning(1000)).toBe(800);
    expect(riderEarning(-5)).toBe(0);
  });
});

describe("codes", () => {
  test("have the expected shape and avoid look-alike characters", () => {
    expect(codes.generateReferralCode()).toMatch(/^[A-HJKMNP-Z2-9]{8}$/);
    expect(codes.generateRiderCode()).toMatch(/^R-[A-HJKMNP-Z2-9]{6}$/);
    expect(codes.generateWaybillId()).toMatch(/^WB-[A-HJKMNP-Z2-9]{10}$/);
    expect(codes.generateWaybillReference()).toMatch(/^EMXWB-[0-9a-f]{24}$/);
  });

  test("are not repeated across a large sample", () => {
    const seen = new Set(Array.from({ length: 5000 }, () => codes.generateReferralCode()));
    expect(seen.size).toBe(5000);
  });

  test("normalizeCode trims and upper-cases", () => {
    expect(codes.normalizeCode("  ab3k ")).toBe("AB3K");
    expect(codes.normalizeCode(undefined)).toBe("");
  });
});

describe("input sanitising", () => {
  test("removes Mongo operators and dotted keys at any depth", () => {
    expect(clean({ email: { $ne: null }, ok: 1, "a.b": 2, nested: [{ $where: "x", fine: true }] })).toEqual({
      email: {},
      ok: 1,
      nested: [{ fine: true }],
    });
  });
});

describe("order quote token", () => {
  const items = [
    { menuItem: "507f1f77bcf86cd799439011", quantity: 2, selectedOptions: [] },
    { menuItem: "507f1f77bcf86cd799439012", quantity: 1, selectedOptions: [{ groupName: "Size", choiceName: "L" }] },
  ];
  const base = { userId: "u1", vendorId: "v1", orderType: "delivery", orderItems: items };

  test("round-trips and locks the fees", () => {
    const token = signQuote({ ...base, itemsTotal: 5000, deliveryFee: 700, serviceFee: 160, distanceKm: 3.2 });
    expect(readQuote(token, base)).toEqual({ itemsTotal: 5000, deliveryFee: 700, serviceFee: 160, distanceKm: 3.2 });
  });

  test("is rejected for another user, vendor, order type or cart", () => {
    const token = signQuote({ ...base, itemsTotal: 5000, deliveryFee: 700, serviceFee: 160, distanceKm: 3.2 });
    expect(readQuote(token, { ...base, userId: "u2" })).toBeNull();
    expect(readQuote(token, { ...base, vendorId: "v2" })).toBeNull();
    expect(readQuote(token, { ...base, orderType: "pickup" })).toBeNull();
    expect(readQuote(token, { ...base, orderItems: [items[0]] })).toBeNull();
  });

  test("garbage and tampered tokens are rejected", () => {
    expect(readQuote("nonsense", base)).toBeNull();
    expect(readQuote(undefined, base)).toBeNull();
    const token = signQuote({ ...base, itemsTotal: 5000, deliveryFee: 700, serviceFee: 160, distanceKm: 3.2 });
    const [h, p, s] = token.split(".");
    const forged = JSON.parse(Buffer.from(p, "base64url").toString());
    forged.df = 0;
    const bad = [h, Buffer.from(JSON.stringify(forged)).toString("base64url"), s].join(".");
    expect(readQuote(bad, base)).toBeNull();
  });

  test("cart hash ignores line order", () => {
    expect(cartHash(items)).toBe(cartHash([...items].reverse()));
  });
});

describe("models (no database)", () => {
  test("Order.pushStatus records timestamps, pickup time and delivery minutes", () => {
    const o = new Order({
      customer: "507f1f77bcf86cd799439011",
      vendor: "507f1f77bcf86cd799439012",
      pricing: { itemsTotal: 1, total: 1 },
    });
    o.pushStatus("picked_up");
    expect(o.pickedUpAt).toBeInstanceOf(Date);
    expect(o.statusTimestamps.picked_up).toBeInstanceOf(Date);

    o.pickedUpAt = new Date(Date.now() - 12 * 60000);
    o.pushStatus("delivered");
    expect(o.deliveredAt).toBeInstanceOf(Date);
    expect(o.deliveryMinutes).toBeCloseTo(12, 0);
    expect(o.statusHistory.map((h) => h.status)).toEqual(["picked_up", "delivered"]);
  });

  test("Order does not overwrite the first time a status was reached", () => {
    const o = new Order({ customer: "507f1f77bcf86cd799439011", vendor: "507f1f77bcf86cd799439012", pricing: { itemsTotal: 1, total: 1 } });
    o.pushStatus("picked_up");
    const first = o.pickedUpAt;
    o.pushStatus("picked_up");
    expect(o.pickedUpAt).toBe(first);
  });

  test("Rider starts with zero revenue and balance and gets a public code", async () => {
    const r = new Rider({ user: "507f1f77bcf86cd799439011" });
    await r.validate();
    expect(r.revenue).toBe(0);
    expect(r.balance).toBe(0);
    expect(r.avgDeliveryMinutes).toBeNull();
    expect(r.publicCode).toMatch(/^R-/);
    expect(r.acceptingWaybills).toBe(true);
    expect(r.showPhone).toBe(false);
  });

  test("Waybill requires its details and tracks delivery time", async () => {
    await expect(new Waybill({}).validate()).rejects.toThrow();
    const w = new Waybill({ status: "created" });
    w.pushStatus("picked_up");
    w.pickedUpAt = new Date(Date.now() - 20 * 60000);
    w.pushStatus("delivered");
    expect(w.deliveryMinutes).toBeCloseTo(20, 0);
  });
});
