const Vendor = require("../models/Vendor");
const Rider = require("../models/Rider");

const ADMIN_ROLES = ["superadmin", "finance", "logistics", "manager"];

/**
 * Who may see an order: the customer who placed it, the vendor that owns it,
 * the rider assigned to it, and staff. `user` is { _id | id, role }.
 */
async function canViewOrder(user, order) {
  if (!user || !order) return false;
  const userId = String(user._id || user.id);

  if (ADMIN_ROLES.includes(user.role)) return true;
  if (String(order.customer?._id || order.customer) === userId) return true;

  if (user.role === "vendor") {
    const vendor = await Vendor.findOne({ owner: userId }).select("_id").lean();
    return !!vendor && String(vendor._id) === String(order.vendor?._id || order.vendor);
  }
  if (user.role === "rider") {
    if (!order.rider) return false;
    const rider = await Rider.findOne({ user: userId }).select("_id").lean();
    return !!rider && String(rider._id) === String(order.rider?._id || order.rider);
  }
  return false;
}

module.exports = { canViewOrder, ADMIN_ROLES };
