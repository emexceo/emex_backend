const Order = require("../models/Order");
const { getIO } = require("../sockets/io");

// Socket.io may not be running (tests, scripts), and a failed push must never
// fail the request that triggered it.
function safeIO() {
  try {
    return getIO();
  } catch {
    return null;
  }
}

/** Pushes the order's latest state to everyone watching it. */
async function broadcastOrder(orderOrId) {
  const io = safeIO();
  if (!io) return;
  try {
    const id = orderOrId?._id || orderOrId;
    const order = await Order.findById(id)
      .populate("customer", "name phone")
      .populate("vendor", "businessName address location contactPhone")
      .populate({ path: "rider", populate: { path: "user", select: "name phone" } })
      .lean();
    if (!order) return;
    io.to(`order:${order._id}`).emit("order:update", order);
    io.to(`vendor:${order.vendor?._id || order.vendor}`).emit("order:update", order);
  } catch (err) {
    console.error("[orderEvents] broadcast failed:", err.message);
  }
}

function emitTo(room, event, payload) {
  const io = safeIO();
  if (io) io.to(room).emit(event, payload);
}

module.exports = { broadcastOrder, emitTo };
