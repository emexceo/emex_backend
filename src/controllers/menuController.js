const asyncHandler = require("express-async-handler");
const MenuItem = require("../models/MenuItem");
const Vendor = require("../models/Vendor");
const analyticsCache = require("../services/cache");

// @desc   Get all menu items for a vendor (public)
// @route  GET /api/menu/vendor/:vendorId
// @access Public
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
    data: items,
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
    "imageUrl",
    "category",
    "price",
    "optionGroups",
    "isAvailable",
    "tags",
  ];
  allowedFields.forEach((field) => {
    if (req.body[field] !== undefined) item[field] = req.body[field];
  });

  await item.save();
  analyticsCache.invalidateVendor(vendor._id);
  res.json({ success: true, data: item });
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
  createMenuItem,
  updateMenuItem,
  deleteMenuItem,
};
