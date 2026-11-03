const Order = require("../models/Order");
const { getIO } = require("../sockets/io");
const analyticsCache = require("./cache");

// Socket.io may not be running (tests, scripts), and a failed push must never
// fail the request that triggered it.
function safeIO() {
  try {
    return getIO();
  } catch {
    return null;
  }
}

/**
 * Pushes the order's latest state to everyone watching it. Every order change
 * (placed, status moved, cancelled) goes through here, so it is also where the
 * vendor's cached analytics are dropped: the dashboard recalculates on the next
 * read instead of showing numbers from before the change.
 */
async function broadcastOrder(orderOrId) {
  try {
    const id = orderOrId?._id || orderOrId;
    const io = safeIO();

    if (!io) {
      // No sockets (tests, scripts): still keep analytics fresh.
      const vendorId = orderOrId?.vendor?._id || orderOrId?.vendor || (await Order.findById(id).select("vendor").lean())?.vendor;
      if (vendorId) analyticsCache.invalidateVendor(vendorId);
      return;
    }

    const order = await Order.findById(id)
      .populate("customer", "name phone")
      .populate("vendor", "businessName address location contactPhone")
      .populate({ path: "rider", populate: { path: "user", select: "name phone" } })
      .lean();
    if (!order) return;
    const vendorId = order.vendor?._id || order.vendor;
    analyticsCache.invalidateVendor(vendorId);
    io.to(`order:${order._id}`).emit("order:update", order);
    io.to(`vendor:${vendorId}`).emit("order:update", order);
  } catch (err) {
    console.error("[orderEvents] broadcast failed:", err.message);
  }
}

function emitTo(room, event, payload) {
  const io = safeIO();
  if (io) io.to(room).emit(event, payload);
}

module.exports = { broadcastOrder, emitTo };
