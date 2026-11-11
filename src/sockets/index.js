const jwt = require("jsonwebtoken");
const Rider = require("../models/Rider");
const Order = require("../models/Order");
const { assignRiderToOrder } = require("../services/assignRider");
const { setIO, getIO } = require("./io");
const { canViewOrder } = require("../services/orderAccess");
const { advanceRiderOrder, RiderOrderError } = require("../services/riderOrders");
const { broadcastOrder } = require("../services/orderEvents");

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

    // Rider auto-joins their own notification room
    if (role === "rider") {
      Rider.findOne({ user: userId })
        .select("_id")
        .then((rider) => {
          if (rider) {
            socket.join(`rider:${rider._id}`);
            socket.join("riders:open"); // new unclaimed waybills
          }
        })
        .catch((err) => console.error("[socket] rider room join failed:", err.message));
    }

    // Everyone joins a room of their own, for booking updates.
    socket.join(`customer:${userId}`);

    // Vendor auto-joins their dashboard room
    if (role === "vendor") {
      const Vendor = require("../models/Vendor");
      Vendor.findOne({ owner: userId })
        .select("_id")
        .then((vendor) => {
          if (vendor) socket.join(`vendor:${vendor._id}`);
        })
        .catch((err) => console.error("[socket] vendor room join failed:", err.message));
    }

    // A participant watches an order (customer opens the tracking screen).
    // Only people who may see the order are let into its room.
    socket.on("order:watch", async (orderId) => {
      try {
        if (!require("mongoose").isValidObjectId(orderId)) return;
        const order = await Order.findById(orderId).select("customer vendor rider").lean();
        if (order && (await canViewOrder({ id: userId, role }, order))) {
          socket.join(`order:${orderId}`);
        }
      } catch (err) {
        console.error("[socket] order:watch failed:", err.message);
      }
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
          // Same code path as the REST route, so timestamps, earnings and
          // the rider's stats are recorded no matter which one the app uses.
          try {
            const updated = await advanceRiderOrder(rider._id, orderId, status);
            return respond(callback, { success: true, order: updated });
          } catch (err) {
            if (err instanceof RiderOrderError) return fail(callback, err.message);
            throw err;
          }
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

        // pushStatus keeps statusHistory and timestamps in sync, which the
        // customer's live tracking timeline is built from.
        order.pushStatus(status);
        await order.save();

        // Notify everyone viewing this order (populated, so names don't blank out)
        await broadcastOrder(order);
        const populated = await Order.findById(orderId).populate("customer", "name");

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

        if (role !== "rider") return;
        if (
          typeof lng !== "number" || typeof lat !== "number" ||
          !Number.isFinite(lng) || !Number.isFinite(lat) ||
          Math.abs(lat) > 90 || Math.abs(lng) > 180
        ) {
          return;
        }

        const rider = await Rider.findOneAndUpdate(
          { user: userId },
          { currentLocation: { type: "Point", coordinates: [lng, lat] } },
          { new: true },
        );
        if (!rider) return;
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