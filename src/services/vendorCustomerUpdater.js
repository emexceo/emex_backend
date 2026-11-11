const VendorCustomer = require("../models/VendorCustomer");

/**
 * Call this exactly once, at the point an order transitions into one of the
 * terminal "done" statuses matched by COMPLETED_FILTER (services/orderRepo.js
 * — "delivered" for delivery orders, "picked_up" for pickup orders; there is
 * no status literally called "completed" in this app's Order schema).
 * Wherever that state transition currently lives in the order-status
 * service — NOT inside the analytics read path. This is what keeps
 * VendorCustomer accurate without ever re-scanning order history.
 *
 * Idempotency: safe to call more than once for the same order as long as
 * the caller only invokes it on the actual completed-transition (not on
 * every read of an already-completed order). If you need it to be safe
 * against duplicate calls for the *same* order, pass an idempotency guard
 * upstream (e.g. a processedAt flag on the order) — this function itself
 * has no way to know if "orderTotal" was already counted once before.
 */
async function recordCompletedOrder({ vendorId, customerId, orderTotal, occurredAt }) {
  await VendorCustomer.findOneAndUpdate(
    { vendor: vendorId, customer: customerId },
    {
      $setOnInsert: { firstOrderAt: occurredAt },
      $max: { lastOrderAt: occurredAt },
      $inc: { orderCount: 1, totalSpent: orderTotal },
    },
    { upsert: true, new: true },
  );
}

module.exports = { recordCompletedOrder };