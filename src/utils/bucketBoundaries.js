/**
 * buildBucketBoundaries(start, end, bucketUnit, bucketCount)
 *
 * Produces `bucketCount + 1` Date boundaries for MongoDB's `$bucket` stage:
 * bucket i covers the half-open range [boundaries[i], boundaries[i+1]).
 *
 * This replaces a naive equal-interval split (`(end-start)/bucketCount`),
 * which has two real problems worth calling out:
 *
 * 1. DRIFT: splitting a 7-day window into 7 equal slices only produces
 *    midnight-aligned days if `end - start` is exactly divisible and free
 *    of calendar irregularities. In practice `end` is `new Date()` (an
 *    arbitrary time-of-day), so equal-interval boundaries land on things
 *    like "2026-08-15T13:42:07.311Z" — a chart bucket that's supposed to
 *    represent "Saturday" instead straddles two calendar days. Over a
 *    month (30 buckets) this drift compounds and buckets stop lining up
 *    with what a human would call "that day".
 *
 * 2. UNIT-BLINDNESS: equal-interval math has no concept of "hour" vs "day" —
 *    it just divides a duration. That silently breaks the moment bucketCount
 *    doesn't evenly divide the window (e.g. `daily` timeframe requesting 24
 *    hourly buckets over a window that isn't exactly 24h due to how `start`
 *    was computed elsewhere), and it can't be reasoned about independently
 *    of whatever `getPeriodRange` happens to produce.
 *
 * This implementation instead steps forward from `start` in real calendar
 * units:
 *   - 'hour'  -> fixed 3,600,000ms increments (hours have no DST ambiguity
 *                for stored UTC instants, so simple arithmetic is correct
 *                and cheap).
 *   - 'day'   -> UTC calendar-day increments via `setUTCDate`, so each
 *                boundary lands on 00:00:00.000 UTC of a real calendar day
 *                rather than an arbitrary 24h-multiple offset from `start`'s
 *                time-of-day. This matters because Order.createdAt is stored
 *                as a UTC instant and "day" buckets should mean "that UTC
 *                calendar day", not "24 hours after start".
 *
 * The LAST boundary is always clamped to exactly `end` (not `start + N units`),
 * so the final bucket never silently extends past the period the caller
 * asked for, even if `bucketCount` units doesn't land exactly on `end`.
 */

const MS_PER_HOUR = 60 * 60 * 1000;

const STEP_STRATEGIES = {
  hour: (date, steps) => new Date(date.getTime() + steps * MS_PER_HOUR),
  day: (date, steps) => {
    const next = new Date(date);
    next.setUTCHours(0, 0, 0, 0);
    next.setUTCDate(next.getUTCDate() + steps);
    return next;
  },
};

function buildBucketBoundaries(start, end, bucketUnit, bucketCount) {
  if (!(start instanceof Date) || !(end instanceof Date) || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new Error(`buildBucketBoundaries: start/end must be valid Dates (got ${start}, ${end})`);
  }
  if (end <= start) {
    throw new Error(`buildBucketBoundaries: end (${end.toISOString()}) must be after start (${start.toISOString()})`);
  }
  if (!Number.isInteger(bucketCount) || bucketCount < 1) {
    throw new Error(`buildBucketBoundaries: bucketCount must be a positive integer (got ${bucketCount})`);
  }
  const step = STEP_STRATEGIES[bucketUnit];
  if (!step) {
    throw new Error(`buildBucketBoundaries: unsupported bucketUnit "${bucketUnit}" (expected "hour" or "day")`);
  }

  const boundaries = [];
  for (let i = 0; i < bucketCount; i++) {
    boundaries.push(step(start, i));
  }
  // Clamp the final boundary to the real period end, rather than
  // `start + bucketCount units`, which may drift past or short of `end`
  // depending on how the caller computed the period.
  boundaries.push(new Date(end));

  return boundaries;
}

module.exports = { buildBucketBoundaries };