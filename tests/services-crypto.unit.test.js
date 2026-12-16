// Pure-logic tests for service pricing (10% platform cut), vendor rules and the
// crypto hub maths. No database needed.
const { computeBookingMoney, settle } = require("../src/utils/bookingMoney");
const rules = require("../src/config/serviceRules");
const { quote, CryptoMathError } = require("../src/utils/cryptoMath");
const { validateAddress } = require("../src/utils/cryptoAddress");
const { resolveBusiness, cleanTags } = require("../src/config/vendorCategories");

describe("booking money: the platform keeps 10%", () => {
  test("splits a plain booking", () => {
    const m = computeBookingMoney({ price: 10000 });
    expect(m.platformFee).toBe(1000);
    expect(m.vendorEarning).toBe(9000);
    expect(m.base).toBe(10000);
    expect(m.total).toBe(m.base + m.processingFee);
  });
  test("home-visit fee is part of what the vendor earns, so the cut applies to it too", () => {
    const m = computeBookingMoney({ price: 8000, fulfilmentFee: 2000 });
    expect(m.base).toBe(10000);
    expect(m.platformFee).toBe(1000);
  });
  test("member discount applies to the service price only, not the fee", () => {
    const m = computeBookingMoney({ price: 10000, fulfilmentFee: 1500, discountPercent: 20 });
    expect(m.discount).toBe(2000);
    expect(m.base).toBe(9500);
    expect(m.platformFee + m.vendorEarning).toBe(m.base);
  });
  test("a free booking charges nothing", () => {
    expect(computeBookingMoney({ price: 0 }).total).toBe(0);
    expect(computeBookingMoney({ price: 5000, discountPercent: 100 }).total).toBe(0);
  });
  test("completed: vendor keeps all but the cut", () => {
    expect(settle({ base: 10000, outcome: "completed" })).toMatchObject({ platformFee: 1000, vendorEarning: 9000, refundDue: 0 });
  });
  test("no-show keeps only the agreed share and refunds the rest", () => {
    expect(settle({ base: 10000, processingFee: 254, outcome: "no_show", retainPercent: 50 })).toMatchObject({ retained: 5000, platformFee: 500, vendorEarning: 4500, refundDue: 5000 });
  });
  test("a full refund returns everything the customer paid", () => {
    expect(settle({ base: 10000, processingFee: 254, outcome: "refund" })).toMatchObject({ vendorEarning: 0, platformFee: 0, refundDue: 10254 });
  });
  test("money is always fully accounted for", () => {
    for (const outcome of ["completed", "no_show", "late_cancel"]) {
      const s = settle({ base: 7777, outcome, retainPercent: 33 });
      expect(s.platformFee + s.vendorEarning + s.refundDue).toBe(7777);
    }
  });
});

describe("vendor rules", () => {
  test("each business type only gets the sections that make sense", () => {
    expect(rules.modulesFor("gym")).toEqual(expect.arrayContaining(["membership"]));
    expect(rules.modulesFor("laundry")).toEqual(expect.arrayContaining(["fulfilment"]));
    expect(rules.modulesFor("laundry")).not.toContain("homeService");
    expect(rules.modulesFor("salon")).toEqual(expect.arrayContaining(["membership", "homeService"]));
    expect(rules.modulesFor("fashion")).toContain("homeService");
  });
  test("laundry: customer can drop off, and pickup appears once the vendor offers it", () => {
    const off = rules.sanitizeRules("laundry", {});
    expect(rules.allowedModes("laundry", off).map((m) => m.mode)).toEqual(["drop_off"]);
    const on = rules.sanitizeRules("laundry", { fulfilment: { pickup: { enabled: true, feeNgn: 800 } } });
    expect(rules.allowedModes("laundry", on)).toEqual(expect.arrayContaining([expect.objectContaining({ mode: "pickup", fee: 800 })]));
  });
  test("laundry must allow at least one way to receive items", () => {
    expect(() => rules.sanitizeRules("laundry", { fulfilment: { dropOff: { enabled: false }, pickup: { enabled: false } } })).toThrow();
  });
  test("barber/salon home service is only offered when enabled and per-service allowed", () => {
    const r = rules.sanitizeRules("salon", { homeService: { enabled: true, feeNgn: 2000 } });
    expect(rules.allowedModes("salon", r).map((m) => m.mode)).toEqual(["in_store", "home_visit"]);
    expect(rules.allowedModes("salon", r, { homeEligible: false }).map((m) => m.mode)).toEqual(["in_store"]);
    expect(rules.allowedModes("salon", rules.sanitizeRules("salon", {})).map((m) => m.mode)).toEqual(["in_store"]);
  });
  test("home visits only: no in-store option", () => {
    const r = rules.sanitizeRules("salon", { homeService: { enabled: true, only: true } });
    expect(rules.allowedModes("salon", r).map((m) => m.mode)).toEqual(["home_visit"]);
  });
  test("membership needs a plan, and sections that don't apply are dropped", () => {
    expect(() => rules.sanitizeRules("gym", { membership: { mode: "required", plans: [] } })).toThrow(/plan/i);
    const g = rules.sanitizeRules("gym", { membership: { mode: "required", plans: [{ name: "Monthly", priceNgn: 20000, durationDays: 30 }] }, homeService: { enabled: true } });
    expect(g.membership.plans[0].id).toMatch(/^pl_/);
    expect(g.homeService).toBeUndefined();
  });
  test("late cancellation follows the free-cancel window", () => {
    const policy = { freeCancelHoursBefore: 4, lateCancelFeePercent: 50 };
    const now = new Date();
    expect(rules.cancellationOutcome(policy, new Date(now.getTime() + 2 * 3600e3), now)).toMatchObject({ late: true, retainPercent: 50 });
    expect(rules.cancellationOutcome(policy, new Date(now.getTime() + 8 * 3600e3), now)).toMatchObject({ late: false, retainPercent: 0 });
  });
});

describe("crypto hub", () => {
  test("buy: customer pays naira rounded up, gets the tokens", () => {
    expect(quote({ type: "buy", rate: 1650, amount: 100 })).toEqual({ amountToken: 100, amountNgn: 165000, receiveAmount: 100 });
  });
  test("buy by naira amount", () => {
    expect(quote({ type: "buy", rate: 1650, amount: 50000, amountIn: "ngn" }).amountNgn).toBe(50000);
  });
  test("sell rounds the naira down so the hub is never short", () => {
    expect(quote({ type: "sell", rate: 1620, amount: 33.333333333 }).receiveAmount).toBe(53999.99);
  });
  test("swap converts at the offer rate", () => {
    expect(quote({ type: "swap", rate: 0.00001538, amount: 250 }).receiveAmount).toBe(0.003845);
  });
  test("bad rates and amounts are refused", () => {
    expect(() => quote({ type: "buy", rate: 0, amount: 1 })).toThrow(CryptoMathError);
    expect(() => quote({ type: "buy", rate: 1, amount: -5 })).toThrow(CryptoMathError);
  });
  test("addresses are checked against the network", () => {
    expect(validateAddress("TRC20", "TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE")).toBeTruthy();
    expect(() => validateAddress("TRC20", "0x52908400098527886E0F7030069857D2E4169EE7")).toThrow();
    expect(validateAddress("ERC20", "0x52908400098527886E0F7030069857D2E4169EE7")).toBeTruthy();
    expect(() => validateAddress("ERC20", "0x123")).toThrow();
  });
  test("nobody can register a crypto vendor", () => {
    expect(() => resolveBusiness("crypto exchange")).toThrow(/Crypto Hub/);
    expect(() => cleanTags(["Haircut", "USDT swaps"])).toThrow(/Crypto Hub/);
    expect(resolveBusiness("gym")).toEqual({ type: "gym", offering: "services" });
  });
});
