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
    // True when this line took units from tracked stock, so a cancelled order
    // knows what to put back.
    stockTracked: { type: Boolean, default: false },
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
    orderType: { type: String, enum: ["delivery", "pickup"], default: "delivery" },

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
      // "points" = the whole order was paid with referral points.
      // A part-points order keeps its payment method ("paystack") and records
      // the points in pointsUsed / pointsValue.
      method: {
        type: String,
        enum: ["paystack", "cash_on_delivery", "points"],
        default: "paystack",
      },
      status: {
        type: String,
        enum: ["pending", "paid", "failed", "refunded"],
        default: "pending",
      },
      reference: String,
      amount: Number, // what was charged through Paystack (total minus points)
      currency: { type: String, default: "NGN" },
      pointsUsed: { type: Number, default: 0, min: 0 },
      pointsValue: { type: Number, default: 0, min: 0 }, // naira those points covered
      pointsRefunded: { type: Boolean, default: false },
    },
    // Set when someone else paid for this order through a shared cart link.
    // `customer` is still the person who ordered, so the order, the receipt and
    // the payment record all belong to them.
    paidBy: {
      name: String,
      email: String,
      sharedCart: { type: mongoose.Schema.Types.ObjectId, ref: "SharedCart" },
    },
    stockRestored: { type: Boolean, default: false },
    // What the rider earns for this delivery. Set when the order is placed,
    // credited to the rider's revenue and balance once, on delivery.
    riderPayout: { type: Number, default: 0 },
    riderCredited: { type: Boolean, default: false },
    // Bumped when assignment finds no rider; lets the team see stuck orders.
    assignAttempts: { type: Number, default: 0 },

    status: { type: String, enum: ORDER_STATUSES, default: "pending" },
    statusHistory: [statusHistorySchema],

    // First time the order entered each status, e.g. statusTimestamps.picked_up.
    // Written by pushStatus() so every code path records it the same way.
    statusTimestamps: Object.fromEntries(ORDER_STATUSES.map((st) => [st, Date])),

    estimatedDeliveryAt: Date,
    pickedUpAt: Date, // rider collected the order from the vendor
    deliveredAt: Date, // order handed to the customer
    deliveryMinutes: Number, // deliveredAt - pickedUpAt, saved when delivered
    cancelReason: String,
    delivery: Boolean,
    pickupcode: String,
  },
  { timestamps: true },
);

orderSchema.index({ customer: 1, createdAt: -1 });
orderSchema.index({ vendor: 1, status: 1 });
orderSchema.index({ rider: 1, status: 1 });

// Unique when set. Partial (not sparse) because orders without a Paystack
// reference (points / COD) simply don't have the field.
orderSchema.index(
  { "payment.reference": 1 },
  { unique: true, partialFilterExpression: { "payment.reference": { $type: "string" } } },
);

// Moves the order to `status` and stamps the time. All status changes go
// through here (REST, sockets, admin) so pickedUpAt / deliveredAt can never
// be missed by one of them.
orderSchema.methods.pushStatus = function (status, note) {
  const now = new Date();
  this.status = status;
  this.statusHistory.push({ status, note, changedAt: now });

  if (!this.get(`statusTimestamps.${status}`)) this.set(`statusTimestamps.${status}`, now);

  if (status === "picked_up" && !this.pickedUpAt) this.pickedUpAt = now;
  if (status === "delivered") {
    this.deliveredAt = this.deliveredAt || now;
    if (this.pickedUpAt) {
      this.deliveryMinutes = Math.round(((this.deliveredAt - this.pickedUpAt) / 60000) * 10) / 10;
    }
  }
};

module.exports = mongoose.model("Order", orderSchema);
module.exports.ORDER_STATUSES = ORDER_STATUSES;