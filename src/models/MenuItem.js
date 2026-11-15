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

class StockError extends Error {
  constructor(message, statusCode = 409) {
    super(message);
    this.statusCode = statusCode;
  }
}

const menuItemSchema = new mongoose.Schema(
  {
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    image: { type: String, default: "" },
    category: { type: String, trim: true }, // e.g. "Starters", "Beverages", "Produce"
    price: { type: Number, required: true, min: 0 },
    optionGroups: [optionGroupSchema],
    // false hides the item from the storefront entirely.
    isAvailable: { type: Boolean, default: true },
    tags: [String], // e.g. ['vegan', 'spicy']

    // Product information shown on the card and in the details sheet.
    brand: { type: String, trim: true, maxlength: 60 },
    unit: { type: String, trim: true, maxlength: 40 }, // "500g", "pack of 6", "per portion"
    condition: { type: String, enum: ['', 'new', 'uk_used', 'refurbished', 'used'], default: '' },

    // Stock. With trackStock off the item is unlimited until the vendor marks
    // it sold out. With it on, every order takes from `stock` and the item
    // stops being orderable at 0. `soldOut` is the vendor's manual switch and
    // works in both modes.
    trackStock: { type: Boolean, default: false },
    stock: { type: Number, default: 0, min: 0 },
    lowStockThreshold: { type: Number, default: 5, min: 0 },
    soldOut: { type: Boolean, default: false },
  },
  { timestamps: true }
);

menuItemSchema.index({ vendor: 1, category: 1 });
menuItemSchema.index({ name: 'text', tags: 'text' });

/** Can a customer order this right now? Works on documents and lean objects. */
function isInStock(item) {
  if (!item || item.isAvailable === false || item.soldOut) return false;
  return !item.trackStock || (item.stock || 0) > 0;
}

/** Units left when stock is tracked, otherwise null (unlimited). */
const unitsLeft = (item) => (item?.trackStock ? Math.max(0, item.stock || 0) : null);

/**
 * What customers get to see. The exact count stays private to the vendor; a
 * customer only learns it once it is low ("Only 3 left").
 */
function publicStock(item) {
  const left = unitsLeft(item);
  const low = left !== null && left > 0 && left <= (item.lowStockThreshold ?? 5);
  return { inStock: isInStock(item), lowStock: low, stockLeft: low ? left : null };
}

/** The public shape of an item: no raw stock numbers, plus the stock flags. */
function toPublicItem(doc) {
  const o = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  delete o.stock;
  delete o.trackStock;
  delete o.lowStockThreshold;
  delete o.soldOut;
  return { ...o, ...publicStock(doc) };
}

/**
 * Takes stock for an order, all or nothing. `lines` are { menuItem, quantity }
 * (the same item may appear on several lines). Each item is decremented in a
 * single conditional update, so two buyers can never take the last unit.
 * Returns the lines that really were taken from tracked stock, which is what
 * releaseStock needs to put back.
 */
menuItemSchema.statics.reserveStock = async function reserveStock(lines) {
  const wanted = new Map();
  for (const l of lines) {
    const id = String(l.menuItem);
    wanted.set(id, (wanted.get(id) || 0) + (Number(l.quantity) || 0));
  }

  const taken = [];
  for (const [id, qty] of wanted) {
    const before = await this.findOneAndUpdate(
      {
        _id: id,
        isAvailable: true,
        soldOut: { $ne: true },
        $or: [{ trackStock: { $ne: true } }, { stock: { $gte: qty } }],
      },
      [
        {
          $set: {
            stock: { $cond: [{ $eq: ['$trackStock', true] }, { $subtract: ['$stock', qty] }, '$stock'] },
          },
        },
      ],
      { new: false, updatePipeline: true }
    ).lean();

    if (!before) {
      await this.releaseStock(taken);
      const item = await this.findById(id).select('name stock trackStock soldOut isAvailable').lean();
      const name = item?.name || 'An item in your cart';
      const left = unitsLeft(item);
      throw new StockError(
        left > 0 && isInStock(item)
          ? `Only ${left} of ${name} left. Please lower the quantity.`
          : `${name} is out of stock.`
      );
    }
    if (before.trackStock) taken.push({ menuItem: id, quantity: qty });
  }
  return taken;
};

/** Puts reserved units back (cancelled order, or a failed checkout). */
menuItemSchema.statics.releaseStock = async function releaseStock(lines) {
  for (const l of lines || []) {
    await this.updateOne({ _id: l.menuItem, trackStock: true }, { $inc: { stock: Number(l.quantity) || 0 } });
  }
};

module.exports = mongoose.model('MenuItem', menuItemSchema);
module.exports.StockError = StockError;
module.exports.isInStock = isInStock;
module.exports.unitsLeft = unitsLeft;
module.exports.publicStock = publicStock;
module.exports.toPublicItem = toPublicItem;
