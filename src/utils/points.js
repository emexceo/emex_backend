const cfg = require("../config/business");

const pointsToNaira = (points) => Math.round(points * cfg.NAIRA_PER_POINT * 100) / 100;

/**
 * How many whole points can be spent on an order of `total` naira by someone
 * holding `balance` points. Points are whole, so an order that isn't an exact
 * multiple of the point value is covered by rounding up to the next point
 * (the customer is told the exact value used; the extra is under one point).
 * Never more points than the order needs, or than the balance.
 */
function maxPointsForOrder(balance, total) {
  const byTotal = Math.ceil(Math.max(0, total) / cfg.NAIRA_PER_POINT);
  return Math.max(0, Math.min(Math.floor(balance || 0), byTotal));
}

module.exports = { pointsToNaira, maxPointsForOrder };
