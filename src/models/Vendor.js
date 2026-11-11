const mongoose = require("mongoose");
const { VENDOR_TYPES, OFFERING_VALUES } = require("../config/vendorCategories");

const vendorSchema = new mongoose.Schema(
  {
    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    businessName: { type: String, required: true, trim: true },
    // Kind of business. The list lives in config/vendorCategories.js so the
    // registration form, filters and validation can never drift apart.
    type: {
      type: String,
      enum: VENDOR_TYPES,
      required: true,
    },
    // What the store offers: sells products, takes bookings, or both. Older
    // vendors have no value stored and read as "products" (the default).
    offering: {
      type: String,
      enum: OFFERING_VALUES,
      default: "products",
    },
    description: { type: String, trim: true },
    profileImage: {
      type: String, // Cloudinary URL
      default: null,
    },
    bannerImage: {
      type: String, // Cloudinary URL
      default: null,
    },
    categories: [String], // e.g. ['Italian', 'Fast Food'] or ['Fruits', 'Dairy']

    address: {
      type: String,
      default: "",
    },
    location: {
      type: {
        type: String,
        enum: ["Point"],
      },
      coordinates: {
        type: [Number], // [lng, lat]
      },
    },

    contactPhone: String,
    // Digits only, international format without "+", e.g. 2348012345678.
    // Powers the one-tap WhatsApp buttons for orders, bookings and chat.
    whatsappNumber: { type: String, trim: true, default: "" },

    // How bookings behave for stores that offer services.
    bookingSettings: {
      slotIntervalMins: { type: Number, default: 30, min: 5, max: 240 }, // how often a start time is offered
      capacityPerSlot: { type: Number, default: 1, min: 1, max: 200 }, // parallel bookings (staff, tables)
      minNoticeMins: { type: Number, default: 60, min: 0, max: 7 * 24 * 60 },
      maxAdvanceDays: { type: Number, default: 30, min: 1, max: 180 },
      autoConfirm: { type: Boolean, default: false }, // false: vendor approves each request
      maxPartySize: { type: Number, default: 10, min: 1, max: 500 },
    },
    openingHours: [
      {
        day: {
          type: String,
          enum: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
        },
        open: String, // "09:00"
        close: String, // "22:00"
      },
    ],

    isOpen: { type: Boolean, default: true }, // manual toggle by vendor
    isApproved: { type: Boolean, default: false }, // admin verification gate
    avgPrepTimeMins: { type: Number, default: 20 },

    rating: { type: Number, default: 0 },
    numReviews: { type: Number, default: 0 },
  },
  { timestamps: true },
);

vendorSchema.index({ location: "2dsphere" });
vendorSchema.index({ businessName: "text", categories: "text" });

module.exports = mongoose.model("Vendor", vendorSchema);
