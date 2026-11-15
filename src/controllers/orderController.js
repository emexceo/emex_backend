const crypto = require("crypto");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const asyncHandler = require("express-async-handler");
const Order = require("../models/Order");
const MenuItem = require("../models/MenuItem");
const { StockError, isInStock, unitsLeft } = require("../models/MenuItem");
const Vendor = require("../models/Vendor");
const Rider = require("../models/Rider");
const User = require("../models/User");
const Transaction = require("../models/Transaction");
const { getRoadDistanceKm } = require("../utils/geo");
const { calculateDeliveryFee, calculateServiceFee, riderEarning } = require("../utils/fee");
const { maxPointsForOrder, pointsToNaira } = require("../utils/points");
const { verifyTransaction } = require("../services/paystackService");
const generatePickupCode = require("../utils/pickup");
const cfg = require("../config/business");
const { canViewOrder } = require("../services/orderAccess");
const { broadcastOrder, emitTo } = require("../services/orderEvents");
const { advanceRiderOrder, RiderOrderError } = require("../services/riderOrders");
const { assignRiderToOrder } = require("../services/assignRider");
const {
  reservePoints,
  restorePoints,
  recordSpend,
  refundOrderPoints,
} = require("../services/points");

const httpError = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

// Controllers throw with res.status() set; services throw errors that carry
// their own statusCode. This keeps both working with the one error handler.
const withStatus = (res, err, fallback = 400) => {
  res.status(err.statusCode || fallback);
  return err;
};

const MAX_ITEM_LINES = 50;
const MAX_QUANTITY = 50;

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------

// Rebuilds items + prices from the DB — never trust client-supplied prices.
// One query for the whole cart.
async function priceItems(vendor, items) {
  if (!Array.isArray(items) || items.length === 0) throw httpError("Order must contain at least one item");
  if (items.length > MAX_ITEM_LINES) throw httpError("Too many items in one order");

  const ids = items.map((i) => i?.menuItemId);
  if (ids.some((id) => !mongoose.isValidObjectId(id))) throw httpError("One of the items in your cart is invalid");

  const menuItems = await MenuItem.find({
    _id: { $in: ids },
    vendor: vendor._id,
    isAvailable: true,
  }).lean();
  const byId = new Map(menuItems.map((m) => [String(m._id), m]));

  let itemsTotal = 0;
  const orderItems = [];
  const wantedById = new Map(); // total quantity per item, across duplicate lines

  for (const reqItem of items) {
    const menuItem = byId.get(String(reqItem.menuItemId));
    if (!menuItem) throw httpError(`Menu item ${reqItem.menuItemId} is unavailable`);
    if (!isInStock(menuItem)) throw httpError(`${menuItem.name} is out of stock.`, 409);

    let unitPrice = menuItem.price;
    const selectedOptions = [];
    (reqItem.selectedOptions || []).forEach((sel) => {
      const group = menuItem.optionGroups?.find((g) => g.name === sel.groupName);
      const choice = group?.choices?.find((c) => c.name === sel.choiceName);
      if (choice) {
        unitPrice += choice.priceModifier || 0;
        selectedOptions.push({
          groupName: sel.groupName,
          choiceName: choice.name,
          priceModifier: choice.priceModifier || 0,
        });
      }
    });

    const quantity = Math.min(MAX_QUANTITY, Math.max(1, parseInt(reqItem.quantity, 10) || 1));
    const wanted = (wantedById.get(String(menuItem._id)) || 0) + quantity;
    wantedById.set(String(menuItem._id), wanted);
    const left = unitsLeft(menuItem);
    if (left !== null && wanted > left) {
      throw httpError(`Only ${left} of ${menuItem.name} left. Please lower the quantity.`, 409);
    }
    const subtotal = unitPrice * quantity;
    itemsTotal += subtotal;

    orderItems.push({
      menuItem: menuItem._id,
      name: menuItem.name,
      image: menuItem.image,
      unitPrice,
      quantity,
      selectedOptions,
      subtotal,
    });
  }

  return { itemsTotal, orderItems };
}

// Road distance from the vendor to the customer. Pickup orders have none.
async function priceDistance({ orderType, vendor, coords }) {
  if (orderType !== "delivery") return null;

  const lat = Number(coords?.lat);
  const lng = Number(coords?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw httpError("Delivery coordinates are required for delivery orders");
  }
  if (!vendor.location?.coordinates?.length) throw httpError("Vendor location is not configured", 500);

  const [vendorLng, vendorLat] = vendor.location.coordinates; // GeoJSON is [lng, lat]
  const { distanceKm, isRoadDistance } = await getRoadDistanceKm(vendorLat, vendorLng, lat, lng);
  if (!isRoadDistance) {
    console.warn(`Order pricing fell back to straight-line distance for vendor ${vendor._id}`);
  }
  return distanceKm;
}

// A signed copy of the numbers the customer was shown. Placing the order with
// it means the fees can't drift between "see the price" and "pay" (distance
// routing can return slightly different answers on two calls, and the
// customer has already paid by the time the order request arrives). It is
// bound to the user, vendor, order type and the exact cart, so it can't be
// reused for anything else, and it expires.
const QUOTE_TTL = "30m";
const QUOTE_AUDIENCE = "order-quote";

const cartHash = (orderItems) =>
  crypto
    .createHash("sha256")
    .update(
      JSON.stringify(
        orderItems
          .map((i) => [
            String(i.menuItem),
            i.quantity,
            i.selectedOptions.map((o) => `${o.groupName}:${o.choiceName}`).sort(),
          ])
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      ),
    )
    .digest("hex");

function signQuote({ userId, vendorId, orderType, orderItems, itemsTotal, deliveryFee, serviceFee, distanceKm }) {
  return jwt.sign(
    {
      u: String(userId),
      v: String(vendorId),
      t: orderType,
      h: cartHash(orderItems),
      it: itemsTotal,
      df: deliveryFee,
      sf: serviceFee,
      km: distanceKm,
    },
    process.env.JWT_SECRET,
    { expiresIn: QUOTE_TTL, audience: QUOTE_AUDIENCE },
  );
}

function readQuote(token, { userId, vendorId, orderType, orderItems }) {
  if (!token || typeof token !== "string") return null;
  try {
    const q = jwt.verify(token, process.env.JWT_SECRET, { audience: QUOTE_AUDIENCE });
    if (
      q.u !== String(userId) ||
      q.v !== String(vendorId) ||
      q.t !== orderType ||
      q.h !== cartHash(orderItems)
    ) {
      return null;
    }
    return { itemsTotal: q.it, deliveryFee: q.df, serviceFee: q.sf, distanceKm: q.km };
  } catch {
    return null;
  }
}

async function computePricing({ vendor, items, orderType, coords }) {
  const { itemsTotal, orderItems } = await priceItems(vendor, items);
  const itemCount = orderItems.reduce((sum, i) => sum + i.quantity, 0);
  const distanceKm = await priceDistance({ orderType, vendor, coords });
  const deliveryFee = calculateDeliveryFee({ orderType, distanceKm });
  const serviceFee = calculateServiceFee({ itemsTotal, itemCount });
  return { itemsTotal, orderItems, distanceKm, deliveryFee, serviceFee };
}

// @desc   Preview delivery/service fees for a would-be order (no order created)
// @route  POST /api/orders/quote
// @access Private (customer)
const getOrderQuote = asyncHandler(async (req, res) => {
  const { vendorId, items, orderType, coords, usePoints } = req.body;

  if (!["delivery", "pickup"].includes(orderType)) {
    res.status(400);
    throw new Error("Order type must be either delivery or pickup");
  }
  if (!mongoose.isValidObjectId(vendorId)) {
    res.status(404);
    throw new Error("Vendor not found");
  }
  const vendor = await Vendor.findById(vendorId);
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor not found");
  }
  if (vendor.offering === "services") {
    res.status(409);
    throw new Error("This store takes bookings only. Book a service instead.");
  }

  let pricing;
  try {
    pricing = await computePricing({ vendor, items, orderType, coords });
  } catch (err) {
    throw withStatus(res, err);
  }

  const { itemsTotal, orderItems, distanceKm, deliveryFee, serviceFee } = pricing;
  const discount = 0;
  const total = itemsTotal + deliveryFee + serviceFee - discount;

  // Points the customer could spend on this order, and what is left to pay.
  const me = await User.findById(req.user._id).select("points").lean();
  const balance = me?.points || 0;
  const maxPoints = maxPointsForOrder(balance, total);
  const pointsApplied = usePoints ? maxPoints : 0;
  const pointsValue = pointsToNaira(pointsApplied);

  res.json({
    success: true,
    data: {
      itemsTotal,
      distanceKm,
      deliveryFee,
      serviceFee,
      discount,
      total,
      points: {
        balance,
        nairaPerPoint: cfg.NAIRA_PER_POINT,
        maxUsable: maxPoints,
        applied: pointsApplied,
        value: pointsValue,
      },
      payable: Math.max(0, total - pointsValue), // what still goes through Paystack
      quoteToken: signQuote({
        userId: req.user._id,
        vendorId: vendor._id,
        orderType,
        orderItems,
        itemsTotal,
        deliveryFee,
        serviceFee,
        distanceKm,
      }),
    },
  });
});

// ---------------------------------------------------------------------------
// Placing an order
// ---------------------------------------------------------------------------

// The client sends deliveryAddress = { address, instructions, coords: { lat, lng, displayName } }.
// The Order model stores { address, instructions, location: { type: "Point", coordinates: [lng, lat] } }.
function buildDeliveryAddress({ address, instructions, coords } = {}) {
  const displayName = typeof coords?.displayName === "string" ? coords.displayName.trim() : "";
  const lat = Number(coords?.lat);
  const lng = Number(coords?.lng);
  const hasPoint = coords?.lat != null && coords?.lng != null && Number.isFinite(lat) && Number.isFinite(lng);

  return {
    address: String(displayName || address || "").slice(0, 300),
    instructions: instructions ? String(instructions).slice(0, 300) : undefined,
    ...(hasPoint && { location: { type: "Point", coordinates: [lng, lat] } }),
  };
}

// @desc   Place a new order
// @route  POST /api/orders
// @access Private (customer)
const placeOrder = asyncHandler(async (req, res) => {
  const { vendorId, items, orderType, deliveryAddress, payment, quoteToken } = req.body;

  // --- Basic validation (cheap checks first, before any DB/network work) ---
  if (!["delivery", "pickup"].includes(orderType)) {
    res.status(400);
    throw new Error("Order type must be either delivery or pickup");
  }
  if (!Array.isArray(items) || items.length === 0) {
    res.status(400);
    throw new Error("Order must contain at least one item");
  }
  if (!mongoose.isValidObjectId(vendorId)) {
    res.status(404);
    throw new Error("Vendor not found");
  }

  const isPickup = orderType === "pickup";
  if (!isPickup && !deliveryAddress) {
    res.status(400);
    throw new Error("A delivery address is required for delivery orders");
  }

  const requestedPoints = Number(req.body.pointsToUse ?? 0);
  if (!Number.isInteger(requestedPoints) || requestedPoints < 0) {
    res.status(400);
    throw new Error("Points to use must be a whole number");
  }

  // `provider` may be omitted when points cover the whole order.
  let method = payment?.provider || (requestedPoints > 0 ? "paystack" : "cash_on_delivery");
  if (!["paystack", "cash_on_delivery"].includes(method)) {
    res.status(400);
    throw new Error("Unsupported payment method");
  }
  if (method === "cash_on_delivery" && !cfg.ALLOW_COD) {
    res.status(400);
    throw new Error("Cash on delivery is not available. Please pay online.");
  }
  if (method === "cash_on_delivery" && requestedPoints > 0) {
    res.status(400);
    throw new Error("Points can't be combined with cash on delivery");
  }

  // --- Vendor ---
  const vendor = await Vendor.findById(vendorId);
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor not found");
  }
  if (vendor.offering === "services") {
    res.status(409);
    throw new Error("This store takes bookings only. Book a service instead.");
  }
  if (!vendor.isOpen) {
    res.status(400);
    throw new Error("This vendor is currently closed");
  }

  // --- Pricing (always from the DB; a signed quote only locks the fees) ---
  let itemsTotal;
  let orderItems;
  let deliveryFee;
  let serviceFee;
  try {
    ({ orderItems } = await priceItems(vendor, items));
    const locked = readQuote(quoteToken, {
      userId: req.user._id,
      vendorId: vendor._id,
      orderType,
      orderItems,
    });
    if (locked) {
      ({ itemsTotal, deliveryFee, serviceFee } = locked);
    } else {
      ({ itemsTotal, orderItems, deliveryFee, serviceFee } = await computePricing({
        vendor,
        items,
        orderType,
        coords: deliveryAddress?.coords,
      }));
    }
  } catch (err) {
    throw withStatus(res, err);
  }
  const total = itemsTotal + deliveryFee + serviceFee;

  // --- Points ---
  const customer = await User.findById(req.user._id).select("points").lean();
  if (requestedPoints > maxPointsForOrder(customer?.points || 0, total)) {
    res.status(400);
    throw new Error("You can't use that many points on this order.");
  }
  const pointsValue = pointsToNaira(requestedPoints);
  const amountDue = Math.max(0, total - pointsValue); // what Paystack must have charged
  if (amountDue === 0) method = "points";

  // --- Payment reference ---
  let reference;
  if (method === "paystack") {
    reference = payment?.reference;
    if (!reference || typeof reference !== "string" || reference.length > 100) {
      res.status(400);
      throw new Error("A payment reference is required for this payment method");
    }
    if (await Order.exists({ "payment.reference": reference })) {
      res.status(409);
      throw new Error("This payment reference has already been used");
    }
  }

  // Take the points first. If anything below fails they are put back.
  let balanceAfter = null;
  if (requestedPoints > 0) {
    try {
      balanceAfter = await reservePoints(req.user._id, requestedPoints);
    } catch (err) {
      throw withStatus(res, err, 409);
    }
  }

  try {
    let transaction = null;

    if (method === "paystack") {
      // Ask Paystack directly; never trust the frontend callback.
      let verified;
      try {
        verified = await verifyTransaction(reference);
      } catch (err) {
        console.error("Paystack verification failed:", err.message);
        res.status(502);
        throw new Error("Could not verify payment with Paystack. Please try again shortly.");
      }

      if (verified.status !== "success") {
        const stillProcessing = ["ongoing", "pending", "processing"].includes(verified.status);
        res.status(stillProcessing ? 409 : 402);
        throw new Error(
          stillProcessing
            ? "Your payment is still being processed. Please wait a moment and try again."
            : "Payment was not successful. Please try again.",
        );
      }

      // Paid, but is it the right amount? Compare in kobo to avoid float issues.
      if (verified.currency !== "NGN" || verified.amountKobo !== Math.round(amountDue * 100)) {
        console.error(
          `Paystack amount mismatch for ${reference}: paid ${verified.amountKobo} kobo, expected ${Math.round(amountDue * 100)}`,
        );
        res.status(400);
        throw new Error("The amount paid does not match the order total. Please contact support.");
      }

      // The webhook and this request race each other; whichever arrives first
      // creates the Transaction record, the other reuses it.
      transaction = await Transaction.findOneAndUpdate(
        { reference },
        {
          $setOnInsert: {
            reference,
            type: "order_payment",
            method: "paystack",
            amount: amountDue,
            currency: "NGN",
            status: "success",
            confirmedAt: new Date(),
          },
        },
        { upsert: true, new: true },
      );
    }

    // --- Take the stock ---
    // The quote already refused anything out of stock, so this only fails when
    // someone else bought the last unit while this customer was paying. The
    // money has been taken by then, so the payment is flagged for a refund.
    let stockTaken;
    try {
      stockTaken = await MenuItem.reserveStock(orderItems);
    } catch (err) {
      if (err instanceof StockError && transaction) {
        await flagRefundDue(transaction, err.message);
        err.message = `${err.message} Your payment will be refunded.`;
      }
      throw withStatus(res, err, 409);
    }
    const takenIds = new Set(stockTaken.map((l) => String(l.menuItem)));
    const linesToSave = orderItems.map((i) => ({ ...i, stockTracked: takenIds.has(String(i.menuItem)) }));

    // --- Create the order ---
    let order;
    try {
      order = await Order.create({
        customer: req.user._id,
        vendor: vendor._id,
        vendorName: vendor.businessName,
        image: vendor.profileImage,
        orderType,
        items: linesToSave,
        deliveryAddress: isPickup ? undefined : buildDeliveryAddress(deliveryAddress),
        pricing: { itemsTotal, deliveryFee, serviceFee, discount: 0, total },
        payment: {
          method,
          status: "paid",
          reference,
          amount: amountDue,
          currency: "NGN",
          pointsUsed: requestedPoints,
          pointsValue,
        },
        riderPayout: isPickup ? 0 : riderEarning(deliveryFee),
        status: "pending",
        statusHistory: [{ status: "pending", changedAt: new Date() }],
        pickupcode: isPickup ? generatePickupCode(7) : undefined,
        delivery: !isPickup,
      });
    } catch (err) {
      await MenuItem.releaseStock(stockTaken);
      // Two requests with the same reference got past the check above at the
      // same time; the unique index let only one through.
      if (err.code === 11000) {
        res.status(409);
        throw new Error("This payment reference has already been used");
      }
      throw err;
    }

    if (requestedPoints > 0) {
      await recordSpend({
        userId: req.user._id,
        points: requestedPoints,
        balanceAfter,
        type: "order_payment",
        order: order._id,
        note: `Order #${String(order._id).slice(-4)}`,
      });
    }

    // Link the payment record to the order. The order exists and is paid for,
    // so a failure here is logged rather than failing the request.
    if (transaction) {
      try {
        transaction.user = req.user._id;
        transaction.order = order._id;
        transaction.vendor = vendor._id;
        transaction.vendorName = vendor.businessName;
        await transaction.save();
      } catch (err) {
        console.error(`Could not link transaction ${transaction.reference} to order ${order._id}:`, err.message);
      }
    }

    await broadcastOrder(order);
    emitTo(`vendor:${vendor._id}`, "order:new", order);

    return res.status(201).json({ success: true, data: order });
  } catch (err) {
    if (requestedPoints > 0) await restorePoints(req.user._id, requestedPoints);
    throw err;
  }
});

// ---------------------------------------------------------------------------
// Reading orders
// ---------------------------------------------------------------------------

// @desc   Get logged-in customer's orders
// @route  GET /api/orders/my
// @access Private (customer)
const getMyOrders = asyncHandler(async (req, res) => {
  const orders = await Order.find({ customer: req.user._id }).select("-paidBy.email").sort("-createdAt").limit(200).lean();
  res.json({ success: true, count: orders.length, data: orders });
});

// @desc   Get orders for the logged-in vendor
// @route  GET /api/orders/vendor?status=pending
// @access Private (vendor)
const getVendorOrders = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findOne({ owner: req.user._id }).select("_id");
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor profile not found");
  }
  const query = { vendor: vendor._id };
  if (typeof req.query.status === "string") query.status = req.query.status;

  const orders = await Order.find(query)
    .sort("-createdAt")
    .limit(300)
    .populate("customer", "name phone")
    .select("-paidBy.email")
    .lean();
  res.json({ success: true, count: orders.length, data: orders });
});

// @desc   Get orders assigned to the logged-in rider
// @route  GET /api/orders/rider
// @access Private (rider)
const getRiderOrders = asyncHandler(async (req, res) => {
  const rider = await Rider.findOne({ user: req.user._id }).select("_id");
  if (!rider) {
    res.status(404);
    throw new Error("Rider profile not found");
  }
  const orders = await Order.find({ rider: rider._id, status: { $ne: "delivered" } })
    .sort("-createdAt")
    .limit(100)
    .populate("vendor", "businessName address location")
    .populate("customer", "name phone")
    .lean();
  res.json({ success: true, count: orders.length, data: orders });
});

// @desc   Get a single order (participants only)
// @route  GET /api/orders/:id
// @access Private
const getOrderById = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(404);
    throw new Error("Order not found");
  }
  const order = await Order.findById(req.params.id)
    .populate("vendor", "businessName address location contactPhone owner")
    .populate("customer", "name phone")
    .populate({ path: "rider", populate: { path: "user", select: "name phone" } });

  // Same answer for "doesn't exist" and "not yours", so ids can't be probed.
  if (!order || !(await canViewOrder(req.user, order))) {
    res.status(404);
    throw new Error("Order not found");
  }

  const data = order.toObject();
  if (data.vendor) delete data.vendor.owner;
  if (data.paidBy) delete data.paidBy.email; // a payer's email isn't for the customer, vendor or rider
  res.json({ success: true, data });
});

// ---------------------------------------------------------------------------
// Status changes
// ---------------------------------------------------------------------------

// What a vendor may move an order to, by its current status.
const VENDOR_NEXT = {
  pending: ["confirmed", "cancelled"],
  confirmed: ["preparing", "cancelled"],
  preparing: ["ready_for_pickup", "cancelled"],
};

// Takes the order out of play: frees the rider's slot, returns points and
// puts the stock back. The stockRestored flag is claimed atomically, so the
// units go back exactly once however many times this runs.
async function releaseCancelledOrder(order) {
  if (order.rider) {
    await Rider.updateOne({ _id: order.rider }, { $pull: { currentOrders: order._id } });
  }
  await refundOrderPoints(order);

  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, stockRestored: { $ne: true } },
    { $set: { stockRestored: true } },
    { new: true },
  );
  if (claimed) {
    await MenuItem.releaseStock(claimed.items.filter((i) => i.stockTracked));
  }
}

// Marks a payment that can't be fulfilled so finance knows to refund it.
async function flagRefundDue(transaction, reason) {
  try {
    transaction.metadata = { ...transaction.metadata, refundDue: true, refundReason: reason };
    transaction.markModified("metadata");
    await transaction.save();
  } catch (err) {
    console.error(`Could not flag transaction ${transaction.reference} for refund:`, err.message);
  }
}

// @desc   Vendor updates order status (confirmed -> preparing -> ready_for_pickup)
// @route  PATCH /api/orders/:id/status
// @access Private (vendor)
const updateOrderStatusByVendor = asyncHandler(async (req, res) => {
  const { status, note } = req.body;
  const allowed = ["confirmed", "preparing", "ready_for_pickup", "cancelled"];
  if (!allowed.includes(status)) {
    res.status(400);
    throw new Error(`Vendor cannot set status to '${status}'`);
  }

  const vendor = await Vendor.findOne({ owner: req.user._id }).select("_id");
  const order =
    vendor && mongoose.isValidObjectId(req.params.id)
      ? await Order.findOne({ _id: req.params.id, vendor: vendor._id })
      : null;
  if (!order) {
    res.status(404);
    throw new Error("Order not found");
  }
  if (!(VENDOR_NEXT[order.status] || []).includes(status)) {
    res.status(400);
    throw new Error(
      `An order that is "${order.status.replaceAll("_", " ")}" can't move to "${status.replaceAll("_", " ")}".`,
    );
  }

  order.pushStatus(status, note);
  if (status === "cancelled") order.cancelReason = note ? String(note).slice(0, 300) : "Cancelled by vendor";
  await order.save();
  if (status === "cancelled") await releaseCancelledOrder(order);

  await broadcastOrder(order);
  res.json({ success: true, data: order });
});

// @desc   Vendor asks for a rider for an order that is ready (auto-picks the nearest available rider)
// @route  POST /api/orders/:id/assign-rider
// @access Private (vendor)
const assignRider = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findOne({ owner: req.user._id }).select("_id");
  const order =
    vendor && mongoose.isValidObjectId(req.params.id)
      ? await Order.findOne({ _id: req.params.id, vendor: vendor._id }).select("status delivery")
      : null;
  if (!order) {
    res.status(404);
    throw new Error("Order not found");
  }
  if (order.status !== "ready_for_pickup" || order.delivery === false) {
    res.status(400);
    throw new Error("Order must be a delivery order that is ready_for_pickup before assigning a rider");
  }

  const result = await new Promise((resolve) => {
    assignRiderToOrder(order._id, resolve).catch((err) => {
      console.error("assignRiderToOrder failed:", err);
      resolve({ success: false, message: "Could not assign a rider. Please try again." });
    });
  });
  if (!result.success) {
    res.status(404);
    throw new Error(result.message || "No available riders found");
  }
  await broadcastOrder(order._id);
  res.json({ success: true, data: result.order, manual: !!result.manual, message: result.message });
});

// @desc   Rider updates status (picked_up -> on_the_way -> delivered)
// @route  PATCH /api/orders/:id/rider-status
// @access Private (rider)
const updateOrderStatusByRider = asyncHandler(async (req, res) => {
  const rider = await Rider.findOne({ user: req.user._id }).select("_id");
  if (!rider || !mongoose.isValidObjectId(req.params.id)) {
    res.status(404);
    throw new Error("Order not found or not assigned to you");
  }
  try {
    const order = await advanceRiderOrder(rider._id, req.params.id, req.body.status);
    res.json({ success: true, data: order });
  } catch (err) {
    if (err instanceof RiderOrderError) throw withStatus(res, err);
    throw err;
  }
});

// @desc   Customer cancels an order (only while pending/confirmed)
// @route  PATCH /api/orders/:id/cancel
// @access Private (customer)
const cancelOrder = asyncHandler(async (req, res) => {
  const order = mongoose.isValidObjectId(req.params.id)
    ? await Order.findOne({ _id: req.params.id, customer: req.user._id })
    : null;
  if (!order) {
    res.status(404);
    throw new Error("Order not found");
  }
  if (!["pending", "confirmed"].includes(order.status)) {
    res.status(400);
    throw new Error("Order can no longer be cancelled");
  }

  const reason = req.body.reason ? String(req.body.reason).slice(0, 300) : undefined;
  order.pushStatus("cancelled", reason);
  order.cancelReason = reason || "Cancelled by customer";
  await order.save();
  await releaseCancelledOrder(order);

  await broadcastOrder(order);
  res.json({ success: true, data: order });
});

module.exports = {
  getOrderQuote,
  placeOrder,
  getMyOrders,
  getVendorOrders,
  getRiderOrders,
  getOrderById,
  updateOrderStatusByVendor,
  assignRider,
  updateOrderStatusByRider,
  cancelOrder,
  // shared with the shared-cart ("pay for me") flow
  priceItems,
  computePricing,
  buildDeliveryAddress,
  releaseCancelledOrder,
  flagRefundDue,
  // exported for tests
  cartHash,
  readQuote,
  signQuote,
};
