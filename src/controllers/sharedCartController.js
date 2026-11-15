const asyncHandler = require("express-async-handler");
const SharedCart = require("../models/SharedCart");
const {
  SharedCartError,
  createSharedCart,
  findByCode,
  cancelSharedCart,
  startPayment,
  confirmWithPaystack,
  toPublicView,
  toOwnerView,
} = require("../services/sharedCartService");

const withStatus = (res, err, fallback = 400) => {
  res.status(err.statusCode || fallback);
  return err;
};

// Runs a service call and turns its SharedCartError into the right HTTP status.
async function run(res, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SharedCartError) throw withStatus(res, err);
    throw err;
  }
}

async function ownCart(req, res) {
  const cart = await findByCode(req.params.code);
  // Same answer for "doesn't exist" and "not yours".
  if (!cart || String(cart.owner) !== String(req.user._id)) {
    res.status(404);
    throw new Error("Pay link not found");
  }
  return cart;
}

// @desc   Share the cart: price it, fix the fees, get a link and QR code to send
// @route  POST /api/shared-carts
// @access Private (customer)
const create = asyncHandler(async (req, res) => {
  const { vendorId, items, orderType, deliveryAddress, note } = req.body;
  const cart = await run(res, () =>
    createSharedCart({ owner: req.user, vendorId, items, orderType, deliveryAddress, note }),
  );
  res.status(201).json({ success: true, data: toOwnerView(cart) });
});

// @desc   The logged-in customer's own pay links (?status=open to see the ones still waiting)
// @route  GET /api/shared-carts/mine
// @access Private (customer)
const mine = asyncHandler(async (req, res) => {
  const filter = { owner: req.user._id };
  if (["open", "paid", "cancelled", "needs_review"].includes(req.query.status)) filter.status = req.query.status;
  const rows = await SharedCart.find(filter).sort("-createdAt").limit(30);
  const now = new Date();
  let data = rows.map((c) => toOwnerView(c, now));
  if (req.query.status === "open") data = data.filter((c) => c.status === "open"); // drop the expired ones
  res.json({ success: true, data });
});

// @desc   One of my pay links: is it paid yet, and which order did it become?
// @route  GET /api/shared-carts/:code/status
// @access Private (customer)
const status = asyncHandler(async (req, res) => {
  const cart = await ownCart(req, res);
  res.json({ success: true, data: toOwnerView(cart) });
});

// @desc   Stop waiting for someone to pay
// @route  POST /api/shared-carts/:code/cancel
// @access Private (customer)
const cancel = asyncHandler(async (req, res) => {
  const cart = await ownCart(req, res);
  const cancelled = await run(res, () => cancelSharedCart(cart));
  res.json({ success: true, data: toOwnerView(cancelled) });
});

// @desc   What the person with the link sees
// @route  GET /api/shared-carts/public/:code
// @access Public (the code is the secret: ~60 bits, and the route is rate limited)
const view = asyncHandler(async (req, res) => {
  const cart = await findByCode(req.params.code);
  if (!cart) {
    res.status(404);
    throw new Error("We couldn't find that pay link.");
  }
  res.json({ success: true, data: await toPublicView(cart) });
});

// @desc   The payer gives a name and email and gets the Paystack reference to pay with
// @route  POST /api/shared-carts/public/:code/pay
// @access Public
const pay = asyncHandler(async (req, res) => {
  const cart = await findByCode(req.params.code);
  if (!cart) {
    res.status(404);
    throw new Error("We couldn't find that pay link.");
  }
  const data = await run(res, () => startPayment(cart, req.body));
  res.json({ success: true, data });
});

// @desc   Confirm payment after Paystack's popup closes. Checks with Paystack itself.
// @route  POST /api/shared-carts/public/:code/confirm
// @access Public
const confirm = asyncHandler(async (req, res) => {
  const cart = await findByCode(req.params.code);
  if (!cart) {
    res.status(404);
    throw new Error("We couldn't find that pay link.");
  }
  const { cart: done } = await run(res, () => confirmWithPaystack(cart, req.body?.reference));
  res.json({ success: true, data: await toPublicView(done) });
});

module.exports = { create, mine, status, cancel, view, pay, confirm };
