const { buildBucketBoundaries } = require("../utils/bucketBoundaries");

/**
 * `$bucket` silently omits any bucket with zero matching documents — it does
 * NOT return `{ _id: <boundary>, revenue: 0, orders: 0 }` for an empty day,
 * it just leaves that boundary out entirely. Left unfixed, a vendor with a
 * quiet Tuesday gets a performance chart with a missing data point instead
 * of a zero, which most charting libraries render as a gap or a
 * misaligned/compressed axis rather than "zero orders that day".
 *
 * This walks every boundary (except the last, which is the closing edge of
 * the final bucket, not a bucket start) and fills in `{ revenue: 0, orders: 0 }`
 * for any boundary `$bucket` didn't return a result for.
 *
 * `label` is a small UX addition so the frontend doesn't have to re-derive
 * "9 AM" / "Aug 15" from a raw boundary Date itself.
 */
function fillBucketGaps(bucketResults, boundaries, bucketUnit) {
  const byBoundary = new Map(bucketResults.filter((r) => r._id !== "other").map((r) => [new Date(r._id).getTime(), r]));

  // boundaries has bucketCount + 1 entries; the last is the closing edge,
  // not a bucket start, so we only iterate up to boundaries.length - 1.
  return boundaries.slice(0, -1).map((boundaryStart) => {
    const existing = byBoundary.get(boundaryStart.getTime());
    return {
      bucketStart: boundaryStart,
      label: formatBucketLabel(boundaryStart, bucketUnit),
      revenue: existing ? existing.revenue : 0,
      orders: existing ? existing.orders : 0,
    };
  });
}

function formatBucketLabel(date, bucketUnit) {
  if (bucketUnit === "hour") {
    return date.toLocaleTimeString("en-US", { hour: "numeric", hour12: true, timeZone: "UTC" });
  }
  // 'day'
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

/**
 * Convenience wrapper: builds boundaries, runs the aggregation via the
 * supplied repository function, and returns a gap-free, labeled series.
 * Kept separate from order.repository.js so the repository stays pure
 * data-access and this stays pure shaping logic.
 */
async function computePerformanceSeries({ vendorId, start, end, bucketUnit, bucketCount, computePerformanceBuckets }) {
  const boundaries = buildBucketBoundaries(start, end, bucketUnit, bucketCount);
  const rawBuckets = await computePerformanceBuckets(vendorId, start, end, boundaries);
  return fillBucketGaps(rawBuckets, boundaries, bucketUnit);
}

module.exports = { fillBucketGaps, formatBucketLabel, computePerformanceSeries };