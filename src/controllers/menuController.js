const asyncHandler = require("express-async-handler");
const mongoose = require("mongoose");
const MenuItem = require("../models/MenuItem");
const { toPublicItem, isInStock } = require("../models/MenuItem");
const Vendor = require("../models/Vendor");
const analyticsCache = require("../services/cache");

const CONDITIONS = ["", "new", "uk_used", "refurbished", "used"];
const MAX_STOCK = 1_000_000;

// @desc   Get all menu items for a vendor (public)
// @route  GET /api/menu/vendor/:vendorId
// @access Public
// Sold-out items are included, flagged inStock: false, so customers can see
// them but not order them. The exact stock count is never sent here.
const getMenuForVendor = asyncHandler(async (req, res) => {
  const { vendorId } = req.params;

  let menuVendorId = vendorId;

  // If the route receives a User ID, resolve it to the Vendor ID.
  const vendor = await Vendor.findOne({ owner: vendorId }).select("_id");

  if (vendor) {
    menuVendorId = vendor._id;
  }

  const items = await MenuItem.find({
    vendor: menuVendorId,
    isAvailable: true,
  }).sort({ category: 1, name: 1 });

  res.status(200).json({
    success: true,
    count: items.length,
    data: items.map(toPublicItem),
  });
});

// Helper: ensures the logged-in vendor owns the given vendor doc; returns the Vendor doc
const getOwnedVendorOrFail = async (userId) => {
  const vendor = await Vendor.findOne({ owner: userId });
  if (!vendor) {
    const err = new Error("Vendor profile not found for this user");
    err.status = 404;
    throw err;
  }
  return vendor;
};

// @desc   The logged-in vendor's whole catalogue, with exact stock numbers
// @route  GET /api/menu/mine
// @access Private (vendor)
const getMyMenu = asyncHandler(async (req, res) => {
  const vendor = await getOwnedVendorOrFail(req.user._id);
  const items = await MenuItem.find({ vendor: vendor._id }).sort({ category: 1, name: 1 });
  res.json({
    success: true,
    count: items.length,
    data: items.map((i) => ({ ...i.toObject(), inStock: isInStock(i) })),
  });
});

// Cleans the product-information and stock fields the vendor sent. Returns
// only the fields that were present, so an update never wipes what it didn't mention.
function pickProductInfo(body, res) {
  const out = {};
  const text = (v, max) => String(v ?? "").trim().slice(0, max);

  if (body.brand !== undefined) out.brand = text(body.brand, 60);
  if (body.unit !== undefined) out.unit = text(body.unit, 40);
  if (body.condition !== undefined) {
    if (!CONDITIONS.includes(body.condition)) {
      res.status(400);
      throw new Error("Condition must be new, uk_used, refurbished or used.");
    }
    out.condition = body.condition;
  }

  const bool = (v) => v === true || v === "true";
  if (body.trackStock !== undefined) out.trackStock = bool(body.trackStock);
  if (body.soldOut !== undefined) out.soldOut = bool(body.soldOut);

  const whole = (v, label) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > MAX_STOCK) {
      res.status(400);
      throw new Error(`${label} must be a whole number of 0 or more.`);
    }
    return n;
  };
  if (body.stock !== undefined && body.stock !== "") out.stock = whole(body.stock, "Stock");
  if (body.lowStockThreshold !== undefined && body.lowStockThreshold !== "") {
    out.lowStockThreshold = whole(body.lowStockThreshold, "Low-stock alert");
  }
  return out;
}

// @desc   Create a menu item under the logged-in vendor's store
// @route  POST /api/menu
// @access Private (vendor)
const createMenuItem = asyncHandler(async (req, res) => {
  const vendor = await getOwnedVendorOrFail(req.user._id);

  const { name, description, image, category, price, optionGroups, tags } =
    req.body;
  const item = await MenuItem.create({
    vendor: vendor._id,
    name,
    description,
    image,
    category,
    price,
    optionGroups,
    tags,
    ...pickProductInfo(req.body, res),
  });
  analyticsCache.invalidateVendor(vendor._id); // menu counts feed the analytics insights

  res.status(201).json({ success: true, data: item });
});

// @desc   Update a menu item (must belong to logged-in vendor)
// @route  PUT /api/menu/:id
// @access Private (vendor)
const updateMenuItem = asyncHandler(async (req, res) => {
  const vendor = await getOwnedVendorOrFail(req.user._id);
  const item = await MenuItem.findOne({
    _id: req.params.id,
    vendor: vendor._id,
  });
  if (!item) {
    res.status(404);
    throw new Error("Menu item not found");
  }

  const allowedFields = [
    "name",
    "description",
    "image",
    "category",
    "price",
    "optionGroups",
    "isAvailable",
    "tags",
  ];
  allowedFields.forEach((field) => {
    if (req.body[field] !== undefined) item[field] = req.body[field];
  });
  Object.assign(item, pickProductInfo(req.body, res));

  await item.save();
  analyticsCache.invalidateVendor(vendor._id);
  res.json({ success: true, data: item });
});

// @desc   Quick stock control: set an exact count, add/remove units, switch
//         stock tracking on or off, or mark an item sold out / back in stock
// @route  PATCH /api/menu/:id/stock
// @access Private (vendor)
// Body: { stock?, delta?, trackStock?, soldOut?, lowStockThreshold? }
const updateStock = asyncHandler(async (req, res) => {
  const vendor = await getOwnedVendorOrFail(req.user._id);
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(404);
    throw new Error("Menu item not found");
  }

  const set = pickProductInfo(
    {
      stock: req.body.stock,
      trackStock: req.body.trackStock,
      soldOut: req.body.soldOut,
      lowStockThreshold: req.body.lowStockThreshold,
    },
    res,
  );

  const hasDelta = req.body.delta !== undefined && req.body.delta !== "";
  const delta = Number(req.body.delta);
  if (hasDelta && (!Number.isInteger(delta) || Math.abs(delta) > MAX_STOCK)) {
    res.status(400);
    throw new Error("Change must be a whole number.");
  }
  if (hasDelta && set.stock !== undefined) {
    res.status(400);
    throw new Error("Send either an exact stock or a change, not both.");
  }
  if (!hasDelta && Object.keys(set).length === 0) {
    res.status(400);
    throw new Error("Nothing to update.");
  }

  // One atomic update, so a sale landing at the same moment can't be lost.
  // A delta never takes stock below zero.
  const stage = { ...set };
  if (hasDelta) stage.stock = { $max: [0, { $add: ["$stock", delta] }] };
  const item = await MenuItem.findOneAndUpdate(
    { _id: req.params.id, vendor: vendor._id },
    [{ $set: stage }],
    { new: true, updatePipeline: true },
  );
  if (!item) {
    res.status(404);
    throw new Error("Menu item not found");
  }

  analyticsCache.invalidateVendor(vendor._id);
  res.json({ success: true, data: { ...item.toObject(), inStock: isInStock(item) } });
});

// @desc   Delete a menu item
// @route  DELETE /api/menu/:id
// @access Private (vendor)
const deleteMenuItem = asyncHandler(async (req, res) => {
  const vendor = await getOwnedVendorOrFail(req.user._id);
  const item = await MenuItem.findOneAndDelete({
    _id: req.params.id,
    vendor: vendor._id,
  });
  if (!item) {
    res.status(404);
    throw new Error("Menu item not found");
  }
  analyticsCache.invalidateVendor(vendor._id);
  res.json({ success: true, data: {} });
});

module.exports = {
  getMenuForVendor,
  getMyMenu,
  createMenuItem,
  updateMenuItem,
  updateStock,
  deleteMenuItem,
};
