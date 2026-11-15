const asyncHandler = require("express-async-handler");
const mongoose = require("mongoose");
const Service = require("../models/Service");
const Vendor = require("../models/Vendor");

const ownVendor = async (req, res) => {
  const vendor = await Vendor.findOne({ owner: req.user._id });
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor profile not found");
  }
  return vendor;
};

const FIELDS = ["name", "description", "image", "category", "price", "priceType", "durationMins", "askPartySize", "isAvailable", "soldOut"];

function pick(body) {
  const out = {};
  FIELDS.forEach((f) => {
    if (body[f] !== undefined) out[f] = body[f];
  });
  if (out.name !== undefined) out.name = String(out.name).trim().slice(0, 120);
  if (out.description !== undefined) out.description = String(out.description).trim().slice(0, 600);
  if (out.category !== undefined) out.category = String(out.category).trim().slice(0, 60);
  if (out.price !== undefined) out.price = Number(out.price);
  if (out.durationMins !== undefined) out.durationMins = Math.round(Number(out.durationMins));
  if (out.priceType !== undefined && !["fixed", "from"].includes(out.priceType)) delete out.priceType;
  if (out.askPartySize !== undefined) out.askPartySize = out.askPartySize === true || out.askPartySize === "true";
  if (out.isAvailable !== undefined) out.isAvailable = out.isAvailable === true || out.isAvailable === "true";
  if (out.soldOut !== undefined) out.soldOut = out.soldOut === true || out.soldOut === "true";
  return out;
}

function validate(res, data, { creating }) {
  if (creating && !data.name) {
    res.status(400);
    throw new Error("Give the service a name.");
  }
  if (data.price !== undefined && (!Number.isFinite(data.price) || data.price < 0)) {
    res.status(400);
    throw new Error("Enter a valid price (0 or more).");
  }
  if (creating && data.price === undefined) {
    res.status(400);
    throw new Error("Enter a price for the service.");
  }
  if (data.durationMins !== undefined && (!Number.isFinite(data.durationMins) || data.durationMins < 5 || data.durationMins > 720)) {
    res.status(400);
    throw new Error("Duration must be between 5 minutes and 12 hours.");
  }
}

// @desc   A store's bookable services (public)
// @route  GET /api/services/vendor/:vendorId
const getServicesForVendor = asyncHandler(async (req, res) => {
  const { vendorId } = req.params;
  if (!mongoose.isValidObjectId(vendorId)) {
    res.status(404);
    throw new Error("Store not found");
  }
  const services = await Service.find({ vendor: vendorId, isAvailable: true }).sort({ category: 1, name: 1 }).lean();
  // Unavailable services stay listed but can't be booked.
  res.json({ success: true, count: services.length, data: services.map((s) => ({ ...s, bookable: !s.soldOut })) });
});

// @desc   The logged-in vendor's own services, including hidden ones
// @route  GET /api/services/mine
const getMyServices = asyncHandler(async (req, res) => {
  const vendor = await ownVendor(req, res);
  const services = await Service.find({ vendor: vendor._id }).sort({ category: 1, name: 1 }).lean();
  res.json({ success: true, count: services.length, data: services });
});

// @route  POST /api/services
const createService = asyncHandler(async (req, res) => {
  const vendor = await ownVendor(req, res);
  if (vendor.offering === "products") {
    res.status(409);
    throw new Error("Your store is set to products only. Change it to “Services” or “Products & services” in your store profile first.");
  }
  const data = pick(req.body);
  validate(res, data, { creating: true });
  const service = await Service.create({ ...data, vendor: vendor._id });
  res.status(201).json({ success: true, data: service });
});

// @route  PUT /api/services/:id
const updateService = asyncHandler(async (req, res) => {
  const vendor = await ownVendor(req, res);
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(404);
    throw new Error("Service not found");
  }
  const service = await Service.findOne({ _id: req.params.id, vendor: vendor._id });
  if (!service) {
    res.status(404);
    throw new Error("Service not found");
  }
  const data = pick(req.body);
  validate(res, data, { creating: false });
  if (data.name === "") {
    res.status(400);
    throw new Error("Give the service a name.");
  }
  Object.assign(service, data);
  await service.save();
  res.json({ success: true, data: service });
});

// @route  DELETE /api/services/:id
const deleteService = asyncHandler(async (req, res) => {
  const vendor = await ownVendor(req, res);
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(404);
    throw new Error("Service not found");
  }
  const service = await Service.findOneAndDelete({ _id: req.params.id, vendor: vendor._id });
  if (!service) {
    res.status(404);
    throw new Error("Service not found");
  }
  res.json({ success: true, data: {} });
});

module.exports = { getServicesForVendor, getMyServices, createService, updateService, deleteService };
