const mongoose = require('mongoose');

const riderSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    vehicleType: { type: String, enum: ['bike', 'motorcycle', 'car', 'bicycle', 'on_foot'], default: 'bicycle' },
    licensePlate: String,
    isAvailable: { type: Boolean, default: false }, // toggled online/offline by rider — independent of capacity below
    isApproved: { type: Boolean, default: false }, // admin verification
    currentLocation: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], default: [0, 0] }, // [lng, lat]
    },
    // Every order currently assigned to this rider (rider_assigned /
    // picked_up / on_the_way) — replaces the old single `currentOrder`
    // field. The cron only assigns while currentOrders.length is below
    // maxConcurrentOrders; delivering/cancelling an order pulls it back out.
    currentOrders: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Order' }],
    // How many simultaneous deliveries this rider can carry — a bicycle
    // rider might realistically handle 1-2, a car rider more. Defaulted
    // conservatively; adjust per rider (e.g. from their vehicleType) once
    // you have real capacity data to tune it against.
    maxConcurrentOrders: { type: Number, default: 100, min: 1 },
    rating: { type: Number, default: 0 },
    numDeliveries: { type: Number, default: 0 },
  },
  { timestamps: true }
);

riderSchema.index({ currentLocation: '2dsphere' });

// Convenience check used by both the cron's claim query (as a mirrored
// $expr) and the controller — keeps the "is this rider full?" logic in one
// place conceptually even though Mongo can't call an instance method
// inside a query itself.
riderSchema.methods.hasCapacity = function hasCapacity() {
  return this.currentOrders.length < this.maxConcurrentOrders;
};

module.exports = mongoose.model('Rider', riderSchema);