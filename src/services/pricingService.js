const Vendor = require("../../models/Vendor"); 
const MenuItem = require("../models/MenuItem");
const { haversineKm } = require("../utils/geo");
const { calculateDeliveryFee, calculateServiceFee } = require("../utils/fee");

class PricingError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

/**
 * Recomputes itemsTotal from the DB (never trust a client-sent subtotal —
 * menu prices can change, or a client could just lie about it), then
 * computes distance/delivery fee/service fee/total.
 *
 * @param {Object} params
 * @param {string} params.vendorId
 * @param {"delivery"|"pickup"} params.orderType
 * @param {{lat:number,lng:number}|undefined} params.coords - required for delivery
 * @param {{menuItemId:string, quantity:number}[]} params.items
 */
async function priceOrder({ vendorId, orderType, coords, items }) {
  if (!vendorId) throw new PricingError("vendorId is required");
  if (!Array.isArray(items) || items.length === 0) {
    throw new PricingError("At least one item is required");
  }
  if (orderType !== "delivery" && orderType !== "pickup") {
    throw new PricingError("orderType must be 'delivery' or 'pickup'");
  }

  const vendor = await Vendor.findById(vendorId).select("location businessName");
  if (!vendor) throw new PricingError("Vendor not found", 404);

  // Pull authoritative prices from the DB, keyed by menu item id.
  const menuItemIds = items.map((i) => i.menuItemId);
  const menuItems = await MenuItem.find({
    _id: { $in: menuItemIds },
    vendor: vendorId,
  });

  const priceById = new Map(menuItems.map((mi) => [String(mi._id), mi.price]));

  let itemsTotal = 0;
  let itemCount = 0;
  const pricedItems = items.map(({ menuItemId, quantity }) => {
    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty <= 0) {
      throw new PricingError(`Invalid quantity for item ${menuItemId}`);
    }
    const price = priceById.get(String(menuItemId));
    if (price == null) {
      throw new PricingError(
        `Menu item ${menuItemId} is unavailable or doesn't belong to this vendor`,
      );
    }
    itemsTotal += price * qty;
    itemCount += qty;
    return { menuItemId, quantity: qty, price };
  });

  let distanceKm = null;
  if (orderType === "delivery") {
    if (
      !coords ||
      typeof coords.lat !== "number" ||
      typeof coords.lng !== "number"
    ) {
      throw new PricingError("coords are required for delivery orders");
    }
    if (!vendor.location?.coordinates) {
      throw new PricingError("Vendor location is not set up", 500);
    }
    const [vendorLng, vendorLat] = vendor.location.coordinates; // GeoJSON is [lng, lat]
    distanceKm = haversineKm(vendorLat, vendorLng, coords.lat, coords.lng);
  }

  const deliveryFee = calculateDeliveryFee({ orderType, distanceKm });
  const serviceFee = calculateServiceFee({ itemsTotal, itemCount });
  const total = Math.round(itemsTotal + deliveryFee + serviceFee);

  return {
    vendor,
    pricedItems,
    itemsTotal,
    itemCount,
    distanceKm,
    deliveryFee,
    serviceFee,
    total,
  };
}

module.exports = { priceOrder, PricingError };