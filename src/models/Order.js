const mongoose = require("mongoose");

const orderItemSchema = new mongoose.Schema(
  {
    menuItem: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "MenuItem",
      required: true,
    },
    name: String, // snapshot at time of order
    image: String, // snapshot of the item's image at time of order
    unitPrice: Number, // snapshot (base price + selected option modifiers)
    quantity: { type: Number, required: true, min: 1 },
    selectedOptions: [
      {
        groupName: String,
        choiceName: String,
        priceModifier: Number,
      },
    ],
    subtotal: Number,
  },
  { _id: false },
);

// Ordered oldest -> newest; used to render a live tracking timeline
const ORDER_STATUSES = [
  "pending", // placed by customer, awaiting vendor confirmation
  "confirmed", // vendor accepted
  "preparing", // vendor is preparing the order
  "ready_for_pickup", // ready, awaiting rider pickup
  "rider_assigned", // a rider has been assigned
  "picked_up", // rider collected the order from vendor
  "on_the_way", // rider en route to customer
  "delivered", // completed
  "cancelled", // cancelled by customer/vendor/admin
];

const statusHistorySchema = new mongoose.Schema(
  {
    status: { type: String, enum: ORDER_STATUSES, required: true },
    changedAt: { type: Date, default: Date.now },
    note: String,
  },
  { _id: false },
);

const orderSchema = new mongoose.Schema(
  {
    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    vendor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Vendor",
      required: true,
    },
    // Snapshots, so order lists and receipts still read correctly if the
    // vendor later renames itself or changes its photos.
    vendorName: { type: String, trim: true },
    image: String, // cover image for the order (first item's image, else the vendor's)
    rider: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Rider",
      default: null,
    },

    items: [orderItemSchema],

    deliveryAddress: {
      address: String,
      location: {
        type: { type: String, enum: ["Point"], default: "Point" },
        coordinates: { type: [Number], default: [0, 0] },
      },
      instructions: String,
    },

    pricing: {
      itemsTotal: { type: Number, required: true },
      deliveryFee: { type: Number, default: 0 },
      serviceFee: { type: Number, default: 0 },
      discount: { type: Number, default: 0 },
      total: { type: Number, required: true },
    },

    payment: {
      method: {
        type: String,
        enum: ["paystack", "cash_on_delivery"],
        default: "paystack",
      },
      status: {
        type: String,
        enum: ["pending", "paid", "failed", "refunded"],
        default: "pending",
      },
      reference: String,
    },
    riderPayout: { type: Number, default: 0 },

    status: { type: String, enum: ORDER_STATUSES, default: "pending" },
    statusHistory: [statusHistorySchema],

    estimatedDeliveryAt: Date,
    deliveredAt: Date,
    cancelReason: String,
    delivery: Boolean,
    pickupcode: String,
  },
  { timestamps: true },
);

orderSchema.index({ customer: 1, createdAt: -1 });
orderSchema.index({ vendor: 1, status: 1 });
orderSchema.index({ rider: 1, status: 1 });

orderSchema.methods.pushStatus = function (status, note) {
  this.status = status;
  this.statusHistory.push({ status, note, changedAt: new Date() });
};

module.exports = mongoose.model("Order", orderSchema);
module.exports.ORDER_STATUSES = ORDER_STATUSES;