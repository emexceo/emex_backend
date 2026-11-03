const { buildBucketBoundaries } = require("../utils/bucketBoundaries");
const { toBusinessWallClock } = require("./period");

/**
 * `$bucket` silently omits any bucket with zero matching documents — it does
 * NOT return `{ _id: <boundary>, revenue: 0, orders: 0 }` for an empty day,
 * it just leaves that boundary out entirely. Left unfixed, a vendor with a
 * quiet Tuesday gets a performance chart with a missing data point instead
 * of a zero, which most charting libraries render as a gap or a
 * misaligned/compressed axis rather than "zero orders that day".
 *
 * This walks every boundary (except the last, which is the closing edge of
 * the final bucket, not a bucket start) and fills in zeros for any boundary
 * `$bucket` didn't return a result for. Several series can be merged in one
 * pass (orders, visits, ...): each is a list of `$bucket` rows keyed by the
 * bucket start, and its fields are copied onto the bucket.
 *
 * `label` / `fullLabel` are a UX addition so the frontend doesn't have to
 * re-derive "9 AM" / "Mon 3" from a raw boundary Date itself — and so labels
 * always show Lagos time, whatever the viewer's browser timezone is.
 */
function indexByBoundary(rows) {
  return new Map(
    (rows || []).filter((r) => r._id !== "other").map((r) => [new Date(r._id).getTime(), r]),
  );
}

function fillBucketGaps(bucketResults, boundaries, bucketUnit, bucketCount = boundaries.length - 1) {
  return mergeBucketSeries(boundaries, bucketUnit, bucketCount, { orders: bucketResults });
}

const ORDER_FIELDS = { revenue: 0, orders: 0, placed: 0, cancelled: 0 };
const VISIT_FIELDS = { visitors: 0, views: 0 };

function mergeBucketSeries(boundaries, bucketUnit, bucketCount, { orders = [], visits = [] } = {}) {
  const orderRows = indexByBoundary(orders);
  const visitRows = indexByBoundary(visits);

  // boundaries has bucketCount + 1 entries; the last is the closing edge,
  // not a bucket start, so we only iterate up to boundaries.length - 1.
  return boundaries.slice(0, -1).map((boundaryStart) => {
    const key = boundaryStart.getTime();
    const o = orderRows.get(key);
    const v = visitRows.get(key);
    const revenue = o?.revenue ?? ORDER_FIELDS.revenue;
    const completed = o?.orders ?? ORDER_FIELDS.orders;
    return {
      bucketStart: boundaryStart,
      label: formatBucketLabel(boundaryStart, bucketUnit, bucketCount),
      fullLabel: formatBucketFullLabel(boundaryStart, bucketUnit),
      revenue,
      orders: completed,
      placed: o?.placed ?? ORDER_FIELDS.placed,
      cancelled: o?.cancelled ?? ORDER_FIELDS.cancelled,
      avgOrderValue: completed > 0 ? Math.round((revenue / completed) * 100) / 100 : 0,
      visitors: v?.visitors ?? VISIT_FIELDS.visitors,
      views: v?.views ?? VISIT_FIELDS.views,
    };
  });
}

// Short axis label: "9 AM" for hours, "Mon 3" for a week, "Nov 3" for a month.
function formatBucketLabel(date, bucketUnit, bucketCount = 30) {
  const wall = toBusinessWallClock(date);
  if (bucketUnit === "hour") {
    return wall.toLocaleTimeString("en-US", { hour: "numeric", hour12: true, timeZone: "UTC" });
  }
  if (bucketCount <= 7) {
    const weekday = wall.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
    return `${weekday} ${wall.getUTCDate()}`;
  }
  return wall.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

// Longer label for tooltips: "Monday, Nov 2" or "Mon, Nov 2 · 4 PM".
function formatBucketFullLabel(date, bucketUnit) {
  const wall = toBusinessWallClock(date);
  const day = wall.toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" });
  if (bucketUnit === "hour") {
    const hour = wall.toLocaleTimeString("en-US", { hour: "numeric", hour12: true, timeZone: "UTC" });
    return `${day} · ${hour}`;
  }
  return day;
}

/**
 * Convenience wrapper: builds boundaries, runs the aggregations via the
 * supplied repository functions, and returns a gap-free, labeled series.
 * Kept separate from the repositories so they stay pure data-access and this
 * stays pure shaping logic.
 */
async function computePerformanceSeries({
  vendorId,
  start,
  end,
  bucketUnit,
  bucketCount,
  computePerformanceBuckets,
  computeVisitBuckets,
}) {
  const boundaries = buildBucketBoundaries(start, end, bucketUnit, bucketCount);
  const [orders, visits] = await Promise.all([
    computePerformanceBuckets(vendorId, start, end, boundaries),
    computeVisitBuckets ? computeVisitBuckets(vendorId, start, end, boundaries) : [],
  ]);
  return mergeBucketSeries(boundaries, bucketUnit, bucketCount, { orders, visits });
}

module.exports = {
  fillBucketGaps,
  mergeBucketSeries,
  formatBucketLabel,
  formatBucketFullLabel,
  computePerformanceSeries,
};
