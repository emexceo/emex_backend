const asyncHandler = require("express-async-handler");
const Order = require("../models/Order");
const MenuItem = require("../models/MenuItem");
const Vendor = require("../models/Vendor");
const Rider = require("../models/Rider");
const Transaction = require("../models/Transaction");
const { getRoadDistanceKm } = require("../utils/geo");
const { calculateDeliveryFee, calculateServiceFee } = require("../utils/fee");
const { verifyTransaction } = require("../services/korapayService");
const generatePickupCode = require("../utils/pickup");

// Emits a real-time event to everyone in an order's room (see src/sockets/index.js)
const emitOrderUpdate = (req, order) => {
  const io = req.app.get("io");
  if (io) io.to(`order:${order._id}`).emit("order:update", order);
};

// Rebuilds items + prices from the DB — never trust client-supplied prices.
// Shared by placeOrder and getOrderQuote so both price the same way.
async function priceItems(vendor, items) {
  let itemsTotal = 0;
  const orderItems = [];

  for (const reqItem of items) {
    const menuItem = await MenuItem.findOne({
      _id: reqItem.menuItemId,
      vendor: vendor._id,
      isAvailable: true,
    });
    if (!menuItem) {
      const err = new Error(`Menu item ${reqItem.menuItemId} is unavailable`);
      err.statusCode = 400;
      throw err;
    }

    let unitPrice = menuItem.price;
    const selectedOptions = [];
    (reqItem.selectedOptions || []).forEach((sel) => {
      const group = menuItem.optionGroups.find((g) => g.name === sel.groupName);
      const choice = group?.choices.find((c) => c.name === sel.choiceName);
      if (choice) {
        unitPrice += choice.priceModifier;
        selectedOptions.push({
          groupName: sel.groupName,
          choiceName: choice.name,
          priceModifier: choice.priceModifier,
        });
      }
    });

    const quantity = Math.max(1, parseInt(reqItem.quantity, 10) || 1);
    const subtotal = unitPrice * quantity;
    itemsTotal += subtotal;

    orderItems.push({
      menuItem: menuItem._id,
      name: menuItem.name,
      unitPrice,
      quantity,
      selectedOptions,
      subtotal,
    });
  }

  return { itemsTotal, orderItems };
}

// Computes road distance from the vendor's stored location to the
// customer's submitted coords. Pickup orders have no distance/delivery fee.
async function priceDistance({ orderType, vendor, coords }) {
  if (orderType !== "delivery") return null;

  if (!coords?.lat || !coords?.lng) {
    const err = new Error(
      "Delivery coordinates are required for delivery orders",
    );
    err.statusCode = 400;
    throw err;
  }
  if (!vendor.location?.coordinates) {
    const err = new Error("Vendor location is not configured");
    err.statusCode = 500;
    throw err;
  }

  const [vendorLng, vendorLat] = vendor.location.coordinates; // GeoJSON is [lng, lat]
  const { distanceKm, isRoadDistance } = await getRoadDistanceKm(
    vendorLat,
    vendorLng,
    coords.lat,
    coords.lng,
  );
  if (!isRoadDistance) {
    console.warn(
      `Order pricing fell back to straight-line distance for vendor ${vendor._id}`,
    );
  }
  return distanceKm;
}

// @desc   Preview delivery/service fees for a would-be order (no order created)
// @route  POST /api/orders/quote
// @access Private (customer)
const getOrderQuote = asyncHandler(async (req, res) => {
  const { vendorId, items, orderType, coords } = req.body;

  const vendor = await Vendor.findById(vendorId);
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor not found");
  }
  if (!items || items.length === 0) {
    res.status(400);
    throw new Error("Order must contain at least one item");
  }

  let itemsTotal, orderItems;
  try {
    ({ itemsTotal, orderItems } = await priceItems(vendor, items));
  } catch (err) {
    res.status(err.statusCode || 400);
    throw err;
  }
  const itemCount = orderItems.reduce((sum, i) => sum + i.quantity, 0);

  let distanceKm;
  try {
    distanceKm = await priceDistance({ orderType, vendor, coords });
  } catch (err) {
    res.status(err.statusCode || 400);
    throw err;
  }

  const deliveryFee = calculateDeliveryFee({ orderType, distanceKm });
  const serviceFee = calculateServiceFee({ itemsTotal, itemCount });
  const discount = 0;
  const total = itemsTotal + deliveryFee + serviceFee - discount;

  res.json({
    success: true,
    data: { itemsTotal, distanceKm, deliveryFee, serviceFee, discount, total },
  });
});

const PAYMENT_METHODS = ["paystack", "cash_on_delivery"];

// The client sends deliveryAddress = { address, instructions, coords: { lat, lng, displayName } }.
// The Order model stores { address, instructions, location: { type: "Point", coordinates: [lng, lat] } }.
// Passing the client's object straight through would drop `coords` (it isn't
// in the schema) and leave the location at its [0, 0] default, which also
// makes the delivery-area check treat every order as having no location.
//
// The stored `address` is the geocoder's full display name, e.g.
// "Abak Road, Uyo, Akwa Ibom State, 520103, Nigeria". If the client didn't
// send one, it falls back to the address the customer typed.
function buildDeliveryAddress({ address, instructions, coords } = {}) {
  const displayName =
    typeof coords?.displayName === "string" ? coords.displayName.trim() : "";
  const lat = Number(coords?.lat);
  const lng = Number(coords?.lng);
  const hasPoint =
    coords?.lat != null &&
    coords?.lng != null &&
    Number.isFinite(lat) &&
    Number.isFinite(lng);

  return {
    address: displayName || address,
    instructions,
    // GeoJSON order is [lng, lat]. Left out when there are no coordinates, so
    // the schema default applies.
    ...(hasPoint && { location: { type: "Point", coordinates: [lng, lat] } }),
  };
}

// @desc   Place a new order
// @route  POST /api/orders
// @access Private (customer)
const placeOrder = asyncHandler(async (req, res) => {
  const { vendorId, items, orderType, deliveryAddress, payment, pricing } =
    req.body;

  // --- Basic validation (cheap checks first, before any DB/network work) ---
  if (!["delivery", "pickup"].includes(orderType)) {
    res.status(400);
    throw new Error("Order type must be either delivery or pickup");
  }
  if (!Array.isArray(items) || items.length === 0) {
    res.status(400);
    throw new Error("Order must contain at least one item");
  }

  const isPickup = orderType === "pickup";
  if (!isPickup && !deliveryAddress) {
    res.status(400);
    throw new Error("A delivery address is required for delivery orders");
  }

  const method = payment?.provider || "cash_on_delivery";
  if (!PAYMENT_METHODS.includes(method)) {
    res.status(400);
    throw new Error("Unsupported payment method");
  }

  // --- Vendor ---
  const vendor = await Vendor.findById(vendorId);
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor not found");
  }
  if (!vendor.isOpen) {
    res.status(400);
    throw new Error("This vendor is currently closed");
  }

  // --- Pricing (always recomputed server-side from the DB) ---
  let itemsTotal, orderItems;
  try {
    ({ itemsTotal, orderItems } = await priceItems(vendor, items));
  } catch (err) {
    res.status(err.statusCode || 400);
    throw err;
  }

  const total = pricing.total;
  const deliveryFee = pricing.deliveryFee;
  const serviceFee = pricing.serviceFee;

  const pickUpCode = isPickup ? generatePickupCode(7) : undefined;

  // --- Payment ---
  let paymentDoc = { method, status: "pending" };
  let transaction = null;

  if (method === "paystack") {
    const reference = payment?.reference;
    if (!reference || typeof reference !== "string") {
      res.status(400);
      throw new Error(
        "A payment reference is required for this payment method",
      );
    }

    // A reference should only ever back one order. (The unique index on
    // payment.reference is the real guarantee; this just fails fast.)
    if (await Order.exists({ "payment.reference": reference })) {
      res.status(409);
      throw new Error("This payment reference has already been used");
    }

    // Ask Paystack directly; never trust the frontend callback.
    let verified;
    try {
      verified = await verifyTransaction(reference);
    } catch (err) {
      console.error("Paystack verification failed:", err.message);
      res.status(502);
      throw new Error(
        "Could not verify payment with Paystack. Please try again shortly.",
      );
    }

    if (verified.status !== "success") {
      const stillProcessing = ["ongoing", "pending", "processing"].includes(
        verified.status,
      );
      res.status(stillProcessing ? 409 : 402);
      throw new Error(
        stillProcessing
          ? "Your payment is still being processed. Please wait a moment and try again."
          : "Payment was not successful. Please try again.",
      );
    }

    // Paid, but is it the right amount? Compare in kobo to avoid float issues.
    if (
      verified.currency !== "NGN" ||
      verified.amountKobo !== Math.round(total * 100)
    ) {
      console.error(
        `Paystack amount mismatch for ${reference}: paid ${verified.amountKobo} kobo, expected ${Math.round(total * 100)}`,
      );
      res.status(400);
      throw new Error(
        "The amount paid does not match the order total. Please contact support.",
      );
    }

    paymentDoc = {
      method,
      status: "paid",
      reference,
      amount: total,
      currency: "NGN",
    };

    // The webhook and this request race each other; whichever arrives first
    // creates the Transaction record, the other reuses it. Adjust the fields
    // below to match your Transaction schema.
    transaction = await Transaction.findOneAndUpdate(
      { reference },
      {
        $setOnInsert: {
          reference,
          provider: "paystack",
          amount: total,
          currency: "NGN",
          status: "success",
        },
      },
      { upsert: true, new: true },
    );
  }

  // --- Create the order ---
  let order;
  try {
    order = await Order.create({
      customer: req.user._id,
      vendor: vendor._id,
      vendorName: vendor.businessName,
      image: vendor.profileImage,
      orderType,
      items: orderItems,
      deliveryAddress: isPickup
        ? undefined
        : buildDeliveryAddress(deliveryAddress),
      pricing: { itemsTotal, deliveryFee, serviceFee, discount: 0, total },
      payment: paymentDoc,
      status: "pending",
      statusHistory: [{ status: "pending", changedAt: new Date() }],
      pickupcode: pickUpCode,
      delivery: !isPickup,
    });
  } catch (err) {
    // Two requests with the same reference got past the check above at the
    // same time; the unique index let only one through.
    if (err.code === 11000) {
      res.status(409);
      throw new Error("This payment reference has already been used");
    }
    throw err;
  }

  // Link the payment record to the order. The order already exists and is
  // paid for, so a failure here is logged rather than failing the request.
  if (transaction) {
    try {
      transaction.user = req.user._id;
      transaction.order = order._id;
      transaction.vendor = vendor._id;
      transaction.vendorName = vendor.businessName;
      await transaction.save();
    } catch (err) {
      console.error(
        `Could not link transaction ${transaction.reference} to order ${order._id}:`,
        err.message,
      );
    }
  }

  emitOrderUpdate(req, order);
  // Notify the vendor's dashboard room of a new incoming order
  const io = req.app.get("io");
  if (io) io.to(`vendor:${vendor._id}`).emit("order:new", order);

  return res.status(201).json({ success: true, data: order });
});
// @desc   Get logged-in customer's orders
// @route  GET /api/orders/my
// @access Private (customer)
const getMyOrders = asyncHandler(async (req, res) => {
  const orders = await Order.find({ customer: req.user._id }).sort(
    "-createdAt",
  );
  res.json({ success: true, count: orders.length, data: orders });
});

// @desc   Get orders for the logged-in vendor
// @route  GET /api/orders/vendor?status=pending
// @access Private (vendor)
const getVendorOrders = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findOne({ owner: req.user._id });
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor profile not found");
  }
  const query = { vendor: vendor._id };
  if (req.query.status) query.status = req.query.status;

  const orders = await Order.find(query)
    .sort("-createdAt")
    .populate("customer", "name phone");
  res.json({ success: true, count: orders.length, data: orders });
});

// @desc   Get orders assigned to the logged-in rider
// @route  GET /api/orders/rider
// @access Private (rider)
const getRiderOrders = asyncHandler(async (req, res) => {
  const rider = await Rider.findOne({ user: req.user._id });
  if (!rider) {
    res.status(404);
    throw new Error("Rider profile not found");
  }
  const orders = await Order.find({
    rider: rider._id,
    status: { $ne: "delivered" },
  })
    .sort("-createdAt")
    .populate("vendor", "businessName address location")
    .populate("customer", "name phone");
  res.json({ success: true, count: orders.length, data: orders });
});

// @desc   Get a single order (participants only)
// @route  GET /api/orders/:id
// @access Private
const getOrderById = asyncHandler(async (req, res) => {
  const order = await Order.findById(req.params.id)
    .populate("vendor", "businessName address location contactPhone")
    .populate("customer", "name phone")
    .populate({
      path: "rider",
      populate: { path: "user", select: "name phone" },
    });

  if (!order) {
    res.status(404);
    throw new Error("Order not found");
  }

  res.json({ success: true, data: order });
});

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

  const vendor = await Vendor.findOne({ owner: req.user._id });
  const order = await Order.findOne({ _id: req.params.id, vendor: vendor._id });
  if (!order) {
    res.status(404);
    throw new Error("Order not found");
  }

  order.pushStatus(status, note);
  if (status === "cancelled")
    order.cancelReason = note || "Cancelled by vendor";
  await order.save();

  emitOrderUpdate(req, order);
  res.json({ success: true, data: order });
});

// @desc   Assign an available rider to an order (auto-pick nearest available rider)
// @route  POST /api/orders/:id/assign-rider
// @access Private (vendor or admin)
const assignRider = asyncHandler(async (req, res) => {
  const order = await Order.findById(req.params.id).populate("vendor");
  if (!order) {
    res.status(404);
    throw new Error("Order not found");
  }
  if (order.status !== "ready_for_pickup") {
    res.status(400);
    throw new Error("Order must be ready_for_pickup before assigning a rider");
  }

  let rider;
  if (req.body.riderId) {
    rider = await Rider.findOne({
      _id: req.body.riderId,
      isAvailable: true,
      isApproved: true,
    });
  } else {
    // Auto-assign nearest available rider to the vendor's location
    rider = await Rider.findOne({
      isAvailable: true,
      isApproved: true,
      currentLocation: {
        $near: {
          $geometry: order.vendor.location,
        },
      },
    });
  }

  if (!rider) {
    res.status(404);
    throw new Error("No available riders found");
  }

  order.rider = rider._id;
  order.pushStatus("rider_assigned");
  await order.save();

  rider.isAvailable = false;
  rider.currentOrder = order._id;
  await rider.save();

  emitOrderUpdate(req, order);
  const io = req.app.get("io");
  if (io) io.to(`rider:${rider._id}`).emit("order:assigned", order);

  res.json({ success: true, data: order });
});

// @desc   Rider updates status (picked_up -> on_the_way -> delivered)
// @route  PATCH /api/orders/:id/rider-status
// @access Private (rider)
const updateOrderStatusByRider = asyncHandler(async (req, res) => {
  const { status } = req.body;
  const allowed = ["picked_up", "on_the_way", "delivered"];
  if (!allowed.includes(status)) {
    res.status(400);
    throw new Error(`Rider cannot set status to '${status}'`);
  }

  const rider = await Rider.findOne({ user: req.user._id });
  const order = await Order.findOne({ _id: req.params.id, rider: rider._id });
  if (!order) {
    res.status(404);
    throw new Error("Order not found or not assigned to you");
  }

  order.pushStatus(status);
  if (status === "delivered") {
    order.deliveredAt = new Date();
    if (order.payment.method === "cash_on_delivery")
      order.payment.status = "paid";
    rider.isAvailable = true;
    rider.currentOrder = null;
    rider.numDeliveries += 1;
    await rider.save();
  }
  await order.save();

  emitOrderUpdate(req, order);
  res.json({ success: true, data: order });
});

// @desc   Customer cancels an order (only while pending/confirmed)
// @route  PATCH /api/orders/:id/cancel
// @access Private (customer)
const cancelOrder = asyncHandler(async (req, res) => {
  const order = await Order.findOne({
    _id: req.params.id,
    customer: req.user._id,
  });
  if (!order) {
    res.status(404);
    throw new Error("Order not found");
  }
  if (!["pending", "confirmed"].includes(order.status)) {
    res.status(400);
    throw new Error("Order can no longer be cancelled");
  }

  order.pushStatus("cancelled", req.body.reason);
  order.cancelReason = req.body.reason || "Cancelled by customer";
  await order.save();

  emitOrderUpdate(req, order);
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
};
