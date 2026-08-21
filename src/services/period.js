/**
 * Timeframe parsing and validation.
 *
 * Security note (objective #18): the incoming `timeframe` string is validated
 * against a strict allow-list and NEVER interpolated into a query or used to
 * build arbitrary date math from user input. All date boundaries are computed
 * server-side from `Date.now()` — the client cannot smuggle in a custom range.
 */

const TIMEFRAMES = Object.freeze(["daily", "weekly", "monthly"]);

function isValidTimeframe(value) {
  return TIMEFRAMES.includes(value);
}

/**
 * Returns the current/previous period boundaries and bucket configuration
 * for a given timeframe, anchored to `now` (injectable for testability).
 */
function getPeriodRange(timeframe, now = new Date()) {
  if (!isValidTimeframe(timeframe)) {
    // Defensive default; controller should already have validated this,
    // but a service must never trust its caller either.
    timeframe = "weekly";
  }

  const end = new Date(now);
  let start, prevStart, prevEnd, bucketUnit, bucketCount;

  switch (timeframe) {
    case "daily":
      start = new Date(end);
      start.setDate(start.getDate() - 1);
      prevEnd = new Date(start);
      prevStart = new Date(prevEnd);
      prevStart.setDate(prevStart.getDate() - 1);
      bucketUnit = "hour";
      bucketCount = 24;
      break;

    case "monthly":
      start = new Date(end);
      start.setMonth(start.getMonth() - 1);
      prevEnd = new Date(start);
      prevStart = new Date(prevEnd);
      prevStart.setMonth(prevStart.getMonth() - 1);
      bucketUnit = "day";
      bucketCount = 30;
      break;

    case "weekly":
    default:
      start = new Date(end);
      start.setDate(start.getDate() - 7);
      prevEnd = new Date(start);
      prevStart = new Date(prevEnd);
      prevStart.setDate(prevStart.getDate() - 7);
      bucketUnit = "day";
      bucketCount = 7;
      break;
  }

  return { start, end, prevStart, prevEnd, bucketUnit, bucketCount, timeframe };
}

module.exports = { TIMEFRAMES, isValidTimeframe, getPeriodRange };