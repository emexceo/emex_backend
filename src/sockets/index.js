const jwt = require('jsonwebtoken');
const Rider = require('../models/Rider');
const Order = require('../models/Order');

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
 *   -> server persists it, then broadcasts to the room of the rider's active order
 */
const initSockets = (io) => {
  // Authenticate every socket connection using the same JWT as REST
  io.use((socket, next) => {
    try {
      const token = socket.handshake.auth?.token || socket.handshake.query?.token;
      if (!token) return next(new Error('Authentication token missing'));
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      socket.user = decoded; // { id, role }
      next();
    } catch (err) {
      next(new Error('Authentication failed'));
    }
  });

  io.on('connection', (socket) => {
    const { id: userId, role } = socket.user;

    // Rider auto-joins their own notification room
    if (role === 'rider') {
      Rider.findOne({ user: userId }).then((rider) => {
        if (rider) socket.join(`rider:${rider._id}`);
      });
    }

    // Vendor auto-joins their dashboard room
    if (role === 'vendor') {
      const Vendor = require('../models/Vendor');
      Vendor.findOne({ owner: userId }).then((vendor) => {
        if (vendor) socket.join(`vendor:${vendor._id}`);
      });
    }

    // Any participant explicitly watches an order (customer opens tracking screen)
    socket.on('order:watch', async (orderId) => {
      socket.join(`order:${orderId}`);
    });

    socket.on('order:unwatch', (orderId) => {
      socket.leave(`order:${orderId}`);
    });

    // Rider streams live GPS coordinates while an order is active
    socket.on('rider:location:update', async ({ lng, lat }) => {
      if (role !== 'rider' || typeof lng !== 'number' || typeof lat !== 'number') return;

      const rider = await Rider.findOneAndUpdate(
        { user: userId },
        { currentLocation: { type: 'Point', coordinates: [lng, lat] } },
        { new: true }
      );
      if (!rider || !rider.currentOrder) return;

      io.to(`order:${rider.currentOrder}`).emit('rider:location', {
        orderId: rider.currentOrder,
        coordinates: [lng, lat],
        updatedAt: new Date(),
      });
    });

    socket.on('disconnect', () => {
      // No-op for now; extend here to mark rider offline after prolonged disconnect if desired
    });
  });
};

module.exports = initSockets;
