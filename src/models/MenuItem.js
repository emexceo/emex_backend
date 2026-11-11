const mongoose = require('mongoose');

const optionChoiceSchema = new mongoose.Schema(
  {
    name: String, // e.g. "Large", "Extra Cheese"
    priceModifier: { type: Number, default: 0 }, // added to base price
  },
  { _id: false }
);

const optionGroupSchema = new mongoose.Schema(
  {
    name: String, // e.g. "Size", "Add-ons"
    required: { type: Boolean, default: false },
    multiSelect: { type: Boolean, default: false },
    choices: [optionChoiceSchema],
  },
  { _id: false }
);

const menuItemSchema = new mongoose.Schema(
  {
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    image: { type: String, default: "" },
    category: { type: String, trim: true }, // e.g. "Starters", "Beverages", "Produce"
    price: { type: Number, required: true, min: 0 },
    optionGroups: [optionGroupSchema],
    isAvailable: { type: Boolean, default: true },
    tags: [String], // e.g. ['vegan', 'spicy']
  },
  { timestamps: true }
);

menuItemSchema.index({ vendor: 1, category: 1 });
menuItemSchema.index({ name: 'text', tags: 'text' });

module.exports = mongoose.model('MenuItem', menuItemSchema);
