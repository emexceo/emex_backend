/**
 * buildBucketBoundaries(start, end, bucketUnit, bucketCount)
 *
 * Produces `bucketCount + 1` Date boundaries for MongoDB's `$bucket` stage:
 * bucket i covers the half-open range [boundaries[i], boundaries[i+1]).
 *
 * Buckets are aligned to real calendar units in business time (Lagos):
 *   - 'hour' -> clock hours (fixed 3,600,000ms steps; no DST ambiguity)
 *   - 'day'  -> Lagos calendar days, each starting at 00:00 Lagos time
 *
 * Why not just split `end - start` into equal slices: `end` is "now" (an
 * arbitrary time of day), so equal slices drift off midnight and a bar that is
 * supposed to be "Saturday" would straddle two days. Stepping forward from the
 * aligned start keeps every bar equal to one real day (or hour).
 *
 * The LAST boundary is the period end (now), so the final bucket is the
 * current, still-running hour/day and never extends past what the caller asked
 * for. `$bucket` needs strictly increasing boundaries, so if `end` lands
 * exactly on the last bucket's start the closing edge is nudged 1ms later.
 */

const { HOUR_MS, DAY_MS, startOfBusinessDay, startOfHour } = require("../services/period");

const STEP_STRATEGIES = {
  hour: { align: startOfHour, size: HOUR_MS },
  day: { align: startOfBusinessDay, size: DAY_MS },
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
  const strategy = STEP_STRATEGIES[bucketUnit];
  if (!strategy) {
    throw new Error(`buildBucketBoundaries: unsupported bucketUnit "${bucketUnit}" (expected "hour" or "day")`);
  }

  const first = strategy.align(start).getTime();
  const boundaries = [];
  for (let i = 0; i < bucketCount; i++) {
    boundaries.push(new Date(first + i * strategy.size));
  }

  const lastStart = boundaries[boundaries.length - 1].getTime();
  boundaries.push(new Date(Math.max(end.getTime(), lastStart + 1)));

  return boundaries;
}

module.exports = { buildBucketBoundaries };
