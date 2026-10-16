const jwt = require("jsonwebtoken");
const Rider = require("../models/Rider");
const Order = require("../models/Order");
const { assignRiderToOrder } = require("../services/assignRider");
const { setIO, getIO } = require("./io");

/**
 * Real-time layer.
 *
 * Rooms used:
 *   order:<orderId>   - customer, vendor & rider watching one order's progress
 *   vendor:<vendorId> - vendor dashboard, for "order:new" notifications
 *   rider:<riderId>   - a specific rider, for "order:assigned" notifications
 *
 * Client flow (customer app tracking an order):
 *   socket.emit('order:watch', orderId)
 *   socket.on('order:update', (order) => ...)
 *   socket.on('rider:location', ({ orderId, coordinates }) => ...)
 *
 * Client flow (rider app):
 *   socket.emit('rider:location:update', { lng, lat })
 *   -> server persists it, then broadcasts to the room of every order the
 *      rider currently has active (a rider can hold more than one, up to
 *      maxConcurrentOrders)
 */

// Which status each role may move an order to, keyed by the order's CURRENT
// status. Delivery orders hand off to a rider; pickup orders (delivery:false)
// skip the rider entirely and are handed straight to the customer.
const DELIVERY_VENDOR_TRANSITIONS = {
  pending: ["confirmed"],
  confirmed: ["preparing"],
  preparing: ["ready_for_pickup"],
  ready_for_pickup: ["rider_assigned"],
};

const PICKUP_VENDOR_TRANSITIONS = {
  pending: ["confirmed"],
  confirmed: ["preparing"],
  preparing: ["ready_for_pickup"],
  ready_for_pickup: ["picked_up"],
};

const RIDER_TRANSITIONS = {
  rider_assigned: ["picked_up"],
  picked_up: ["on_the_way"],
  on_the_way: ["delivered"],
};

// The client waits on this ack, so every path must answer it. Callback is
// optional on the wire, so guard against clients that don't send one.
function respond(callback, payload) {
  if (typeof callback === "function") callback(payload);
}

function fail(callback, message) {
  respond(callback, { success: false, message });
}

// The io instance is stored in ./io.js (set below by initSockets), not here.
// Modules that need to emit outside a socket event handler (e.g.
// services/assignRider.js sending 'order:assigned') must require getIO from
// "../sockets/io" rather than from this file: this file requires assignRider,
// so requiring it back from assignRider is a circular import that leaves
// getIO undefined.

const initSockets = (io) => {
  setIO(io);

  // Authenticate every socket connection using the same JWT as REST
  io.use((socket, next) => {
    try {
      const token =
        socket.handshake.auth?.token || socket.handshake.query?.token;
      if (!token) return next(new Error("Authentication token missing"));
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      socket.user = decoded; // { id, role }
      next();
    } catch (err) {
      next(new Error("Authentication failed"));
    }
  });

  io.on("connection", (socket) => {
    const { id: userId, role } = socket.user;
    console.log(`User with ${socket.user.id} connected`);

    // Rider auto-joins their own notification room
    if (role === "rider") {
      Rider.findOne({ user: userId }).then((rider) => {
        if (rider) socket.join(`rider:${rider._id}`);
      });
    }

    // Vendor auto-joins their dashboard room
    if (role === "vendor") {
      const Vendor = require("../models/Vendor");
      Vendor.findOne({ owner: userId }).then((vendor) => {
        if (vendor) socket.join(`vendor:${vendor._id}`);
      });
    }

    // Any participant explicitly watches an order (customer opens tracking screen)
    socket.on("order:watch", async (orderId) => {
      console.log(`Watching this order ${orderId}`);
      socket.join(`order:${orderId}`);
    });

    socket.on("order:unwatch", (orderId) => {
      socket.leave(`order:${orderId}`);
    });

    socket.on("order:update-status", async (payload, callback) => {
      try {
        const { orderId, status } = payload || {};

        if (!orderId || !Order.ORDER_STATUSES.includes(status)) {
          return fail(callback, "Invalid order or status.");
        }

        const order = await Order.findById(orderId);
        if (!order) return fail(callback, "Order not found");

        // --- Who is asking, and what may they do to THIS order? ---
        let allowedNext = [];

        if (role === "vendor") {
          const Vendor = require("../models/Vendor");
          const vendor = await Vendor.findOne({ owner: userId }).select("_id");
          if (!vendor || String(vendor._id) !== String(order.vendor)) {
            return fail(callback, "You can't update this order.");
          }
          // Orders without a `delivery` flag (older ones) count as delivery.
          const transitions =
            order.delivery === false
              ? PICKUP_VENDOR_TRANSITIONS
              : DELIVERY_VENDOR_TRANSITIONS;
          allowedNext = transitions[order.status] || [];
        } else if (role === "rider") {
          const rider = await Rider.findOne({ user: userId }).select("_id");
          if (!rider || String(order.rider) !== String(rider._id)) {
            return fail(callback, "You can't update this order.");
          }
          allowedNext = RIDER_TRANSITIONS[order.status] || [];
        } else {
          return fail(callback, "You can't update this order.");
        }

        if (!allowedNext.includes(status)) {
          return fail(
            callback,
            `An order that is "${order.status.replaceAll("_", " ")}" can't move to "${status.replaceAll("_", " ")}".`,
          );
        }

        // The vendor marking a delivery order ready for a rider kicks off rider
        // assignment immediately instead of waiting on a poll. Not awaited:
        // it does its own DB writes and emits ('order:assigned' to the
        // claimed rider) on its own time, and answers the client through the
        // callback it's given.
        if (status === "rider_assigned") {
          assignRiderToOrder(orderId, (result) =>
            respond(callback, result),
          ).catch((err) => {
            console.error(
              `[socket] assignRiderToOrder failed for order ${orderId}:`,
              err,
            );
            fail(callback, "Could not assign a rider. Please try again.");
          });
          return;
        }

        // pushStatus keeps statusHistory in sync, which the customer's live
        // tracking timeline is built from.
        order.pushStatus(status);
        await order.save();

        // Notify everyone viewing this order
        io.to(`order:${orderId}`).emit("order:update", order);

        // The vendor dashboard shows the customer's name, so it needs the
        // populated order. An unpopulated one would blank the name out.
        const populated = await Order.findById(orderId).populate(
          "customer",
          "name",
        );
        io.to(`vendor:${order.vendor}`).emit("order:update", populated);

        // Respond to the requesting client
        respond(callback, { success: true, order: populated });
      } catch (err) {
        console.error(err);
        fail(callback, "Unable to update order.");
      }
    });

    // Rider streams live GPS coordinates while an order is active. There's
    // no orderId in this payload by design (the rider app just reports
    // "here's where I am"), so we look up which order(s) this rider is
    // currently on and broadcast to each of those order rooms — using
    // `currentOrders` (plural array), which is what the Rider schema
    // actually has; a rider can hold more than one active order up to
    // maxConcurrentOrders.
    socket.on("rider:location:update", async (payload) => {
      try {
        const { lng, lat } = payload || {};
        console.log(`[socket] rider:location:update from user ${userId} (role "${role}")`, lat, lng);

        // These used to return silently, which made "it isn't reaching the
        // server" impossible to tell apart from "it arrived and was ignored".
        if (role !== "rider") {
          console.warn(
            `[socket] location ignored: the token's role is "${role}", expected "rider"`,
          );
          return;
        }
        if (typeof lng !== "number" || typeof lat !== "number") {
          console.warn("[socket] location ignored: lat/lng must be numbers", payload);
          return;
        }

        const rider = await Rider.findOneAndUpdate(
          { user: userId },
          { currentLocation: { type: "Point", coordinates: [lng, lat] } },
          { new: true },
        );
        if (!rider) {
          console.warn(`[socket] location ignored: no Rider document for user ${userId}`);
          return;
        }
        if (!rider.currentOrders?.length) return; // saved; no active order to broadcast to

        const updatedAt = new Date();
        for (const orderId of rider.currentOrders) {
          io.to(`order:${orderId}`).emit("rider:location", {
            orderId,
            coordinates: [lng, lat],
            updatedAt,
          });
        }
      } catch (err) {
        console.error("[socket] rider:location:update failed:", err);
      }
    });

    socket.on("disconnect", () => {
      // No-op for now; extend here to mark rider offline after prolonged disconnect if desired
    });
  });
};

module.exports = {initSockets, getIO};