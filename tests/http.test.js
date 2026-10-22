// HTTP-level checks that don't need a database.
const crypto = require("crypto");
const request = require("supertest");
const mongoose = require("mongoose");

mongoose.set("bufferCommands", false); // fail fast instead of waiting on a DB that isn't there

const app = require("../src/app");

const sign = (body) =>
  crypto.createHmac("sha512", process.env.PAYSTACK_SECRET_KEY).update(body).digest("hex");

describe("basics and hardening", () => {
  test("unknown routes return JSON 404", async () => {
    const res = await request(app).get("/api/nope");
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });

  test("health reports 503 when the database is down", async () => {
    const res = await request(app).get("/api/health");
    expect(res.status).toBe(503);
  });

  test("sets security headers and hides Express", async () => {
    const res = await request(app).get("/api/health");
    expect(res.headers["x-powered-by"]).toBeUndefined();
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["strict-transport-security"]).toBeDefined();
  });

  test("malformed JSON is a 400, not a 500", async () => {
    const res = await request(app).post("/api/auth/login").set("Content-Type", "application/json").send("{bad json");
    expect(res.status).toBe(400);
  });

  test("oversized bodies are refused", async () => {
    const res = await request(app).post("/api/auth/login").send({ email: "a@b.co", password: "x".repeat(300_000) });
    expect(res.status).toBe(413);
  });
});

describe("authentication is required", () => {
  const protectedRoutes = [
    ["get", "/api/orders/my"],
    ["post", "/api/orders"],
    ["post", "/api/orders/quote"],
    ["get", "/api/orders/507f1f77bcf86cd799439011"],
    ["get", "/api/riders/me"],
    ["get", "/api/riders/me/waybills"],
    ["post", "/api/riders/me/payouts"],
    ["get", "/api/referrals/me"],
    ["post", "/api/referrals/withdraw"],
    ["get", "/api/banks"],
    ["get", "/api/transactions/me"],
    ["get", "/api/transactions"],
    ["get", "/api/admin/stats"],
    ["get", "/api/admin/waybills"],
  ];
  test.each(protectedRoutes)("%s %s -> 401 without a token", async (method, path) => {
    const res = await request(app)[method](path);
    expect(res.status).toBe(401);
  });

  test("a garbage token is rejected", async () => {
    const res = await request(app).get("/api/referrals/me").set("Authorization", "Bearer not.a.token");
    expect(res.status).toBe(401);
  });

  test("the old client-writable transactions route is gone", async () => {
    const res = await request(app).post("/api/transactions").send({ type: "order_payment", amount: 1 });
    expect([401, 404]).toContain(res.status);
  });
});

describe("Paystack webhook", () => {
  const body = JSON.stringify({ event: "charge.success", data: { reference: "x" } });

  test("rejects a missing or wrong signature", async () => {
    const none = await request(app).post("/api/paystack").set("Content-Type", "application/json").send(body);
    expect(none.status).toBe(401);
    const wrong = await request(app)
      .post("/api/paystack")
      .set("Content-Type", "application/json")
      .set("x-paystack-signature", "0".repeat(128))
      .send(body);
    expect(wrong.status).toBe(401);
  });

  test("a signature made with another key is rejected", async () => {
    const forged = crypto.createHmac("sha512", "someone-elses-key").update(body).digest("hex");
    const res = await request(app)
      .post("/api/paystack")
      .set("Content-Type", "application/json")
      .set("x-paystack-signature", forged)
      .send(body);
    expect(res.status).toBe(401);
  });

  test("a correctly signed event we don't handle is acknowledged", async () => {
    const ignored = JSON.stringify({ event: "customeridentification.success", data: {} });
    const res = await request(app)
      .post("/api/webhooks/paystack")
      .set("Content-Type", "application/json")
      .set("x-paystack-signature", sign(ignored))
      .send(ignored);
    expect(res.status).toBe(200);
  });
});

describe("registration input checks (before any database work)", () => {
  test("rejects a short password", async () => {
    const res = await request(app)
      .post("/api/auth/register")
      .send({ name: "A", email: "a@example.com", phone: "0801", password: "short" });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/password/i);
  });

  test("rejects a bad email", async () => {
    const res = await request(app)
      .post("/api/auth/register")
      .send({ name: "A", email: "nope", phone: "0801", password: "longenough1" });
    expect(res.status).toBe(400);
  });

  test("admin roles can't be self-registered", async () => {
    const res = await request(app)
      .post("/api/auth/register")
      .send({ name: "A", email: "a@example.com", phone: "0801", password: "longenough1", role: "finance" });
    expect(res.status).toBe(403);
  });
});

describe("waybill input checks", () => {
  test("a waybill without details is rejected before it touches the database", async () => {
    const res = await request(app).post("/api/public/waybills").send({ riderCode: "R-ABC234" });
    expect(res.status).toBe(400);
  });
});
