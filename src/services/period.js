/**
 * Timeframe parsing, validation and business-time helpers.
 *
 * Security note (objective #18): the incoming `timeframe` string is validated
 * against a strict allow-list and NEVER interpolated into a query or used to
 * build arbitrary date math from user input. All date boundaries are computed
 * server-side from `Date.now()` — the client cannot smuggle in a custom range.
 *
 * Business time: vendors think in Lagos days (UTC+1, no daylight saving), so
 * "Monday" on the chart must mean Monday in Lagos, not Monday in UTC. Lagos is
 * a whole-hour offset, which also means hour boundaries are the same instants
 * in UTC and Lagos — only day boundaries and labels need shifting.
 */

const TIMEFRAMES = Object.freeze(["daily", "weekly", "monthly"]);

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// Africa/Lagos = UTC+1 all year. Shared with the visit tracker so both agree
// on which calendar day a moment belongs to.
const BUSINESS_TZ_OFFSET_MS = HOUR_MS;
const BUSINESS_TZ_OFFSET = "+01:00"; // same offset, in the form Mongo date operators accept

function isValidTimeframe(value) {
  return TIMEFRAMES.includes(value);
}

/** Midnight (Lagos) at the start of the business day containing `date`, as a UTC instant. */
function startOfBusinessDay(date) {
  const shifted = date.getTime() + BUSINESS_TZ_OFFSET_MS;
  return new Date(Math.floor(shifted / DAY_MS) * DAY_MS - BUSINESS_TZ_OFFSET_MS);
}

/** Start of the clock hour containing `date`. */
function startOfHour(date) {
  return new Date(Math.floor(date.getTime() / HOUR_MS) * HOUR_MS);
}

/** "YYYY-MM-DD" of the business day containing `date`. */
function businessDayKey(date) {
  return new Date(date.getTime() + BUSINESS_TZ_OFFSET_MS).toISOString().slice(0, 10);
}

/** A Date whose UTC fields read as Lagos wall-clock time (for formatting only). */
function toBusinessWallClock(date) {
  return new Date(date.getTime() + BUSINESS_TZ_OFFSET_MS);
}

/**
 * Returns the current/previous period boundaries and bucket configuration
 * for a given timeframe, anchored to `now` (injectable for testability).
 *
 *   daily   - the last 24 hours, in 24 hourly buckets (the current hour is the last)
 *   weekly  - today and the 6 Lagos days before it, in 7 daily buckets
 *   monthly - today and the 29 Lagos days before it, in 30 daily buckets
 *
 * The comparison period starts exactly one period earlier and is cut to the
 * same elapsed length, so "this week so far" is compared with "last week at
 * the same point" rather than with a full, longer week.
 */
function getPeriodRange(timeframe, now = new Date()) {
  if (!isValidTimeframe(timeframe)) {
    // Defensive default; controller should already have validated this,
    // but a service must never trust its caller either.
    timeframe = "weekly";
  }

  const end = new Date(now);
  let start;
  let spanMs;
  let bucketUnit;
  let bucketCount;

  switch (timeframe) {
    case "daily":
      start = new Date(startOfHour(end).getTime() - 23 * HOUR_MS);
      spanMs = DAY_MS;
      bucketUnit = "hour";
      bucketCount = 24;
      break;

    case "monthly":
      start = new Date(startOfBusinessDay(end).getTime() - 29 * DAY_MS);
      spanMs = 30 * DAY_MS;
      bucketUnit = "day";
      bucketCount = 30;
      break;

    case "weekly":
    default:
      start = new Date(startOfBusinessDay(end).getTime() - 6 * DAY_MS);
      spanMs = 7 * DAY_MS;
      bucketUnit = "day";
      bucketCount = 7;
      break;
  }

  const prevStart = new Date(start.getTime() - spanMs);
  const prevEnd = new Date(prevStart.getTime() + (end.getTime() - start.getTime()));

  return { start, end, prevStart, prevEnd, bucketUnit, bucketCount, timeframe };
}

/** Trailing window used for "when do my customers order" patterns. */
const PATTERN_DAYS = 30;

function getPatternRange(now = new Date()) {
  const end = new Date(now);
  const start = new Date(startOfBusinessDay(end).getTime() - (PATTERN_DAYS - 1) * DAY_MS);
  return { start, end, days: PATTERN_DAYS };
}

module.exports = {
  TIMEFRAMES,
  HOUR_MS,
  DAY_MS,
  BUSINESS_TZ_OFFSET_MS,
  BUSINESS_TZ_OFFSET,
  PATTERN_DAYS,
  isValidTimeframe,
  startOfBusinessDay,
  startOfHour,
  businessDayKey,
  toBusinessWallClock,
  getPeriodRange,
  getPatternRange,
};
