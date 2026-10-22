const cfg = require("../config/business");

/**
 * Rider rating (1.0 - 5.0) from average delivery time in minutes.
 * Pure function so it can be tested without a database.
 */
function ratingFromAverage(avgMinutes, deliveries = Infinity) {
  if (!Number.isFinite(avgMinutes) || avgMinutes < 0 || !(deliveries > 0)) return 0;

  const { RATING_FAST_MINUTES: fast, RATING_SLOW_MINUTES: slow } = cfg;
  const t = Math.min(1, Math.max(0, (avgMinutes - fast) / (slow - fast)));
  const raw = 5 - t * 4;

  const weight = cfg.RATING_PRIOR_WEIGHT;
  const blended =
    deliveries >= weight || !Number.isFinite(deliveries)
      ? raw
      : (cfg.RATING_PRIOR * (weight - deliveries) + raw * deliveries) / weight;

  return Math.round(blended * 10) / 10;
}

/** Minutes between two dates, or null when the pair isn't a usable sample. */
function deliveryMinutes(pickedUpAt, deliveredAt) {
  if (!pickedUpAt || !deliveredAt) return null;
  const minutes = (new Date(deliveredAt) - new Date(pickedUpAt)) / 60000;
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > cfg.MAX_DELIVERY_MINUTES) {
    return null;
  }
  return minutes;
}

module.exports = { ratingFromAverage, deliveryMinutes };
