const User = require("../../src/models/User");
const Rider = require("../../src/models/Rider");
const Vendor = require("../../src/models/Vendor");
const MenuItem = require("../../src/models/MenuItem");
const Order = require("../../src/models/Order");
const generateToken = require("../../src/utils/generateToken");
const { generateReferralCode } = require("../../src/utils/codes");

let n = 0;
const uid = () => `${Date.now()}${++n}`;

async function makeUser(overrides = {}) {
  const id = uid();
  const user = await User.create({
    name: `Test User ${id}`,
    email: `user${id}@example.com`,
    phone: `0801${String(id).slice(-7)}`,
    password: "password123",
    isVerified: true,
    role: "customer",
    referralCode: generateReferralCode(),
    ...overrides,
  });
  return { user, token: generateToken(user._id, user.role) };
}

async function makeRider(overrides = {}, userOverrides = {}) {
  const { user, token } = await makeUser({ role: "rider", referralCode: undefined, ...userOverrides });
  const rider = await Rider.create({ user: user._id, isApproved: true, isAvailable: true, ...overrides });
  return { user, token, rider };
}

async function makeVendorWithItem(price = 2000) {
  const { user, token } = await makeUser({ role: "vendor", referralCode: undefined });
  const vendor = await Vendor.create({
    owner: user._id,
    businessName: "Test Kitchen",
    type: "restaurant",
    isApproved: true,
    isOpen: true,
    location: { type: "Point", coordinates: [7.9128, 5.0377] },
  });
  const item = await MenuItem.create({ vendor: vendor._id, name: "Jollof", price, isAvailable: true });
  return { user, token, vendor, item };
}

async function makeOrder({ customer, vendor, rider, status = "rider_assigned", riderPayout = 400 }) {
  return Order.create({
    customer: customer._id,
    vendor: vendor._id,
    orderType: "delivery",
    delivery: true,
    items: [],
    pricing: { itemsTotal: 2000, deliveryFee: 500, serviceFee: 100, total: 2600 },
    payment: { method: "paystack", status: "paid", reference: `ref-${uid()}` },
    riderPayout,
    rider: rider?._id,
    status,
    statusHistory: [{ status }],
  });
}

module.exports = { makeUser, makeRider, makeVendorWithItem, makeOrder };
