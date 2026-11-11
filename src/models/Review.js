const mongoose = require("mongoose");

// One rating per customer per store. Customers can change theirs later, which
// updates this same row, so a store's rating can't be inflated by one person
// rating over and over.
const reviewSchema = new mongoose.Schema(
  {
    vendor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Vendor",
      required: true,
    },
    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    // The completed order that made this customer eligible to rate.
    order: { type: mongoose.Schema.Types.ObjectId, ref: "Order" },
    rating: {
      type: Number,
      required: true,
      min: 1,
      max: 5,
      validate: {
        validator: Number.isInteger,
        message: "Rating must be a whole number from 1 to 5.",
      },
    },
    comment: { type: String, trim: true, maxlength: 500 },
  },
  { timestamps: true },
);

reviewSchema.index({ vendor: 1, customer: 1 }, { unique: true });
reviewSchema.index({ vendor: 1, createdAt: -1 });

module.exports = mongoose.model("Review", reviewSchema);