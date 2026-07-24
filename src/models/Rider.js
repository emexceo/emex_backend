const mongoose = require('mongoose');

const riderSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    vehicleType: { type: String, enum: ['bike', 'motorcycle', 'car', 'bicycle', 'on_foot'], default: 'motorcycle' },
    licensePlate: String,
    isAvailable: { type: Boolean, default: false }, // toggled online/offline by rider
    isApproved: { type: Boolean, default: false }, // admin verification
    currentLocation: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], default: [0, 0] }, // [lng, lat]
    },
    currentOrder: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
    rating: { type: Number, default: 0 },
    numDeliveries: { type: Number, default: 0 },
  },
  { timestamps: true }
);

riderSchema.index({ currentLocation: '2dsphere' });

module.exports = mongoose.model('Rider', riderSchema);
