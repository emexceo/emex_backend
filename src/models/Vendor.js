const mongoose = require("mongoose");

const vendorSchema = new mongoose.Schema(
  {
    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    businessName: { type: String, required: true, trim: true },
    type: {
      type: String,
      enum: ["restaurant", "grocery", "local spot", "lounge", "mall"], // 'spot' = pharmacy, bakery, misc local shop, etc.
      required: true,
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
        default: "Point",
      },
      coordinates: {
        type: [Number], // [lng, lat]
        default: undefined,
      },
    },

    contactPhone: String,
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
