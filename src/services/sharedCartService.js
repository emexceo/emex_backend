const mongoose = require("mongoose");
const SharedCart = require("../models/SharedCart");
const Order = require("../models/Order");
const MenuItem = require("../models/MenuItem");
const { StockError } = require("../models/MenuItem");
const Vendor = require("../models/Vendor");
const User = require("../models/User");
const Transaction = require("../models/Transaction");
const { verifyTransaction } = require("./paystackService");
const { broadcastOrder, emitTo } = require("./orderEvents");
const { riderEarning } = require("../utils/fee");
const generatePickupCode = require("../utils/pickup");
const { generateSharedCartCode, generateSharedCartReference, normalizeCode } = require("../utils/codes");
const { priceItems, computePricing, buildDeliveryAddress } = require("../controllers/orderController");
const cfg = require("../config/business");

class SharedCartError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

const HOUR_MS = 60 * 60 * 1000;
const RECENT_PAYMENT_MS = 15 * 60 * 1000; // a payment window opened this recently may still be in progress
const clean = (v, max) => String(v ?? "").trim().slice(0, max);
const emailOk = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || ""));
const isExpired = (cart, now = new Date()) => cart.status === "open" && cart.expiresAt <= now;

/** The order service errors (out of stock, vendor closed...) carry their own status codes. */
const asCartError = (err) =>
  err instanceof SharedCartError || err instanceof StockError || err.statusCode
    ? new SharedCartError(err.message, err.statusCode || 400)
    : err;

// ---------------------------------------------------------------------------
// The owner shares a cart
// ---------------------------------------------------------------------------

/**
 * Prices the cart from the menu, fixes the fees, and saves it as a shared cart
 * with a link code. Nothing is paid or reserved yet.
 */
async function createSharedCart({ owner, vendorId, items, orderType, deliveryAddress, note }) {
  if (!["delivery", "pickup"].includes(orderType)) {
    throw new SharedCartError("Order type must be either delivery or pickup");
  }
  const isPickup = orderType === "pickup";
  if (!isPickup && !clean(deliveryAddress?.address, 300) && !clean(deliveryAddress?.coords?.displayName, 300)) {
    throw new SharedCartError("A delivery address is required for delivery orders");
  }
  if (!mongoose.isValidObjectId(vendorId)) throw new SharedCartError("Vendor not found", 404);

  const vendor = await Vendor.findById(vendorId);
  if (!vendor) throw new SharedCartError("Vendor not found", 404);
  if (vendor.offering === "services") {
    throw new SharedCartError("This store takes bookings only. Book a service instead.", 409);
  }
  if (!vendor.isOpen) throw new SharedCartError("This vendor is currently closed");

  const now = new Date();
  const open = await SharedCart.countDocuments({ owner: owner._id, status: "open", expiresAt: { $gt: now } });
  if (open >= cfg.SHARED_CART_MAX_OPEN) {
    throw new SharedCartError("You already have several pay links waiting. Cancel one or wait for it to be paid.", 409);
  }

  let priced;
  try {
    priced = await computePricing({ vendor, items, orderType, coords: deliveryAddress?.coords });
  } catch (err) {
    throw asCartError(err);
  }
  const { itemsTotal, orderItems, deliveryFee, serviceFee } = priced;

  return SharedCart.create({
    code: generateSharedCartCode(),
    owner: owner._id,
    vendor: vendor._id,
    vendorName: vendor.businessName,
    vendorImage: vendor.profileImage,
    orderType,
    items: orderItems.map((i) => ({ menuItem: i.menuItem, quantity: i.quantity })),
    lines: orderItems.map((i) => ({ name: i.name, quantity: i.quantity, unitPrice: i.unitPrice, subtotal: i.subtotal })),
    deliveryAddress: isPickup ? undefined : buildDeliveryAddress(deliveryAddress),
    pricing: { itemsTotal, deliveryFee, serviceFee, total: itemsTotal + deliveryFee + serviceFee },
    note: clean(note, 200) || undefined,
    expiresAt: new Date(now.getTime() + cfg.SHARED_CART_TTL_HOURS * HOUR_MS),
  });
}

async function findByCode(code) {
  const c = normalizeCode(code);
  return c ? SharedCart.findOne({ code: c }) : null;
}

/** The owner stops waiting. Refused if someone has just opened the payment window. */
async function cancelSharedCart(cart) {
  const recent = cart.payment?.lastInitAt && Date.now() - cart.payment.lastInitAt.getTime() < RECENT_PAYMENT_MS;
  if (recent) {
    throw new SharedCartError("Someone has just started paying for this. Give it a few minutes before cancelling.", 409);
  }
  const cancelled = await SharedCart.findOneAndUpdate(
    { _id: cart._id, status: "open" },
    { $set: { status: "cancelled" } },
    { new: true },
  );
  if (!cancelled) throw new SharedCartError("This pay link can't be cancelled any more.", 409);
  return cancelled;
}

// ---------------------------------------------------------------------------
// The payer pays
// ---------------------------------------------------------------------------

/**
 * Re-reads the menu and checks the cart is still what was shared: everything
 * in stock, and the same item prices. Throws a SharedCartError if not.
 */
async function recheck(cart) {
  const vendor = await Vendor.findById(cart.vendor);
  if (!vendor) throw new SharedCartError("This store is no longer available.", 409);
  if (!vendor.isOpen) throw new SharedCartError(`${vendor.businessName} is closed right now. Try again when it opens.`, 409);

  let priced;
  try {
    priced = await priceItems(
      vendor,
      cart.items.map((i) => ({ menuItemId: i.menuItem, quantity: i.quantity })),
    );
  } catch (err) {
    throw asCartError(err);
  }
  // The items were priced as one line each, so compare against the saved item total.
  if (priced.itemsTotal !== cart.pricing.itemsTotal) {
    throw new SharedCartError("Prices at this store have changed. Ask them to share their cart again.", 409);
  }
  return { vendor, orderItems: priced.orderItems };
}

/**
 * Step 1 for the payer: their name and email, and a fresh Paystack reference.
 * The amount is the one fixed when the cart was shared.
 */
async function startPayment(cart, { name, email }) {
  if (cart.status === "paid") throw new SharedCartError("This order has already been paid for. Thank you!", 409);
  if (cart.status !== "open") throw new SharedCartError("This pay link is no longer active.", 409);
  if (isExpired(cart)) throw new SharedCartError("This pay link has expired. Ask them to share their cart again.", 410);

  const payerName = clean(name, 100);
  if (!payerName || !emailOk(email)) throw new SharedCartError("Your name and a valid email are required.");

  await recheck(cart);

  const reference = generateSharedCartReference();
  const updated = await SharedCart.findOneAndUpdate(
    { _id: cart._id, status: "open" },
    {
      $push: { "payment.references": reference },
      $set: { payer: { name: payerName, email: clean(email, 200).toLowerCase() }, "payment.lastInitAt": new Date() },
    },
    { new: true },
  );
  if (!updated) throw new SharedCartError("This pay link is no longer active.", 409);

  return {
    reference,
    amount: cart.pricing.total,
    amountKobo: Math.round(cart.pricing.total * 100),
    email: updated.payer.email,
  };
}

/**
 * Money has arrived but the order can't be made (the stock went, the price
 * moved, the owner cancelled). Park the cart and flag the payment so finance
 * refunds it. The payment is still recorded against the owner.
 */
async function parkPaidCart(cart, paid, reason) {
  const now = new Date();
  await SharedCart.updateOne(
    { _id: cart._id },
    { $set: { status: "needs_review", failureReason: reason, "payment.reference": paid.reference, "payment.paidAt": now } },
  );
  try {
    await Transaction.findOneAndUpdate(
      { reference: paid.reference },
      {
        $set: {
          user: cart.owner,
          vendor: cart.vendor,
          vendorName: cart.vendorName,
          description: `Paid by ${cart.payer?.name || "a friend"} (could not be fulfilled)`,
          metadata: { sharedCart: String(cart._id), paidBy: cart.payer, refundDue: true, refundReason: reason },
        },
        $setOnInsert: {
          reference: paid.reference,
          type: "order_payment",
          amount: paid.amountKobo / 100,
          currency: paid.currency || "NGN",
          method: "paystack",
          status: "success",
          confirmedAt: now,
        },
      },
      { upsert: true },
    );
  } catch (err) {
    console.error(`Could not record refund flag for shared cart ${cart.code}:`, err.message);
  }
  throw new SharedCartError(`${reason} Your payment will be refunded.`, 409);
}

/**
 * Step 2: a payment has gone through. Called by the payer's confirm call and
 * by the Paystack webhook, in whatever order they arrive; running it twice is
 * safe. `paid` is what Paystack says was charged. On success the order is
 * created for the cart's owner and the payment is recorded against them.
 * Returns { cart, order }.
 */
async function finalizePayment(cart, paid) {
  if (cart.status === "paid") return { cart, order: cart.order ? await Order.findById(cart.order) : null };

  if (paid.status !== "success") throw new SharedCartError("Payment was not successful.", 402);
  const expectedKobo = Math.round(cart.pricing.total * 100);
  if (paid.currency !== "NGN" || paid.amountKobo !== expectedKobo) {
    console.error(`Shared cart ${cart.code}: paid ${paid.amountKobo} ${paid.currency}, expected ${expectedKobo} kobo`);
    throw new SharedCartError("The amount paid does not match the order total. Please contact support.", 400);
  }
  if (!cart.payment.references.includes(paid.reference)) {
    throw new SharedCartError("That payment doesn't belong to this order.", 400);
  }

  // Only one caller gets to build the order.
  const claimed = await SharedCart.findOneAndUpdate(
    { _id: cart._id, status: { $in: ["open", "cancelled"] } },
    { $set: { status: "processing", "payment.reference": paid.reference } },
    { new: true },
  );
  if (!claimed) {
    const fresh = await SharedCart.findById(cart._id);
    if (fresh.status === "paid") return { cart: fresh, order: fresh.order ? await Order.findById(fresh.order) : null };
    if (fresh.status === "processing") throw new SharedCartError("Your payment is being processed. One moment…", 409);
    throw new SharedCartError("This order couldn't be completed. Your payment will be refunded.", 409);
  }
  // The owner cancelled just before the money arrived.
  if (cart.status === "cancelled") return parkPaidCart(claimed, paid, "This pay link had been cancelled.");

  let vendor;
  let orderItems;
  try {
    ({ vendor, orderItems } = await recheck(claimed));
  } catch (err) {
    return parkPaidCart(claimed, paid, err.message);
  }

  let taken;
  try {
    taken = await MenuItem.reserveStock(orderItems);
  } catch (err) {
    if (err instanceof StockError) return parkPaidCart(claimed, paid, err.message);
    await SharedCart.updateOne({ _id: claimed._id }, { $set: { status: "open" } });
    throw err;
  }
  const takenIds = new Set(taken.map((l) => String(l.menuItem)));

  const isPickup = claimed.orderType === "pickup";
  const plain = claimed.toObject();
  const now = new Date();
  let order;
  try {
    order = await Order.create({
      customer: claimed.owner,
      vendor: vendor._id,
      vendorName: vendor.businessName,
      image: vendor.profileImage,
      orderType: claimed.orderType,
      items: orderItems.map((i) => ({ ...i, stockTracked: takenIds.has(String(i.menuItem)) })),
      deliveryAddress: isPickup ? undefined : plain.deliveryAddress,
      pricing: {
        itemsTotal: plain.pricing.itemsTotal,
        deliveryFee: plain.pricing.deliveryFee,
        serviceFee: plain.pricing.serviceFee,
        discount: 0,
        total: plain.pricing.total,
      },
      payment: { method: "paystack", status: "paid", reference: paid.reference, amount: claimed.pricing.total, currency: "NGN" },
      paidBy: { name: claimed.payer?.name, email: claimed.payer?.email, sharedCart: claimed._id },
      riderPayout: isPickup ? 0 : riderEarning(claimed.pricing.deliveryFee),
      status: "pending",
      statusHistory: [{ status: "pending", changedAt: now }],
      pickupcode: isPickup ? generatePickupCode(7) : undefined,
      delivery: !isPickup,
    });
  } catch (err) {
    await MenuItem.releaseStock(taken);
    if (err.code === 11000) {
      // The same payment already made an order; use it.
      const existing = await Order.findOne({ "payment.reference": paid.reference });
      if (existing) {
        await SharedCart.updateOne({ _id: claimed._id }, { $set: { status: "paid", order: existing._id } });
        return { cart: await SharedCart.findById(claimed._id), order: existing };
      }
    }
    await SharedCart.updateOne({ _id: claimed._id }, { $set: { status: "open" } });
    throw err;
  }

  // The payment is recorded against the person who ordered, not the payer.
  try {
    await Transaction.findOneAndUpdate(
      { reference: paid.reference },
      {
        $set: {
          user: claimed.owner,
          order: order._id,
          vendor: vendor._id,
          vendorName: vendor.businessName,
          description: `Paid by ${claimed.payer?.name || "a friend"}`,
          metadata: { sharedCart: String(claimed._id), paidBy: { name: claimed.payer?.name, email: claimed.payer?.email } },
        },
        $setOnInsert: {
          reference: paid.reference,
          type: "order_payment",
          amount: claimed.pricing.total,
          currency: "NGN",
          method: "paystack",
          status: "success",
          confirmedAt: now,
        },
      },
      { upsert: true },
    );
  } catch (err) {
    console.error(`Could not record transaction for shared cart ${claimed.code}:`, err.message);
  }

  const done = await SharedCart.findOneAndUpdate(
    { _id: claimed._id },
    { $set: { status: "paid", order: order._id, "payment.paidAt": now } },
    { new: true },
  );

  await broadcastOrder(order);
  emitTo(`vendor:${vendor._id}`, "order:new", order);
  emitTo(`customer:${claimed.owner}`, "sharedcart:paid", { code: claimed.code, orderId: String(order._id) });
  return { cart: done, order };
}

/** The payer's confirm call: ask Paystack directly, never trust the browser. */
async function confirmWithPaystack(cart, reference) {
  if (cart.status === "paid") return finalizePayment(cart);
  const ref = clean(reference, 100);
  if (!cart.payment.references.includes(ref)) {
    throw new SharedCartError("That payment doesn't belong to this order.", 400);
  }

  let verified;
  try {
    verified = await verifyTransaction(ref);
  } catch (err) {
    console.error("Paystack verification failed:", err.message);
    throw new SharedCartError("Could not verify the payment yet. Please try again in a moment.", 502);
  }
  if (["ongoing", "pending", "processing"].includes(verified.status)) {
    throw new SharedCartError("Your payment is still being processed. Please wait a moment.", 409);
  }
  return finalizePayment(cart, { ...verified, reference: ref });
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

const firstName = (name) => String(name || "").trim().split(/\s+/)[0] || "Someone";

/** What the person holding the link sees. No address, no account details. */
async function toPublicView(cart, now = new Date()) {
  let orderStatus = null;
  if (cart.status === "paid" && cart.order) {
    orderStatus = (await Order.findById(cart.order).select("status").lean())?.status || null;
  }
  const expired = isExpired(cart, now);
  return {
    code: cart.code,
    status: expired ? "expired" : cart.status === "processing" ? "open" : cart.status === "needs_review" ? "needs_review" : cart.status,
    ownerName: firstName((await User.findById(cart.owner).select("name").lean())?.name),
    vendorName: cart.vendorName,
    vendorImage: cart.vendorImage,
    orderType: cart.orderType,
    note: cart.note || null,
    lines: cart.toObject().lines,
    pricing: cart.toObject().pricing,
    expiresAt: cart.expiresAt,
    paidBy: cart.status === "paid" ? cart.payer?.name || null : null,
    orderStatus,
  };
}

/** What the owner sees about their own shares. */
const toOwnerView = (cart, now = new Date()) => ({
  code: cart.code,
  status: isExpired(cart, now) ? "expired" : cart.status,
  vendor: String(cart.vendor),
  vendorName: cart.vendorName,
  total: cart.pricing.total,
  itemCount: (cart.lines || []).reduce((n, l) => n + l.quantity, 0),
  expiresAt: cart.expiresAt,
  paidBy: cart.status === "paid" ? cart.payer?.name || null : null,
  orderId: cart.order ? String(cart.order) : null,
  createdAt: cart.createdAt,
});

module.exports = {
  SharedCartError,
  createSharedCart,
  findByCode,
  cancelSharedCart,
  startPayment,
  finalizePayment,
  confirmWithPaystack,
  toPublicView,
  toOwnerView,
};
