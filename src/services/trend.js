/**
 * Pure helpers for computing period-over-period trends.
 * No I/O, no Mongo — easy to unit test in isolation.
 */

const EPSILON = 1e-9;

/**
 * Percentage change from `previous` to `current`.
 *
 * Rules (all deliberate — do not "simplify" without re-reading these):
 *  - previous === 0 && current === 0  -> 0   (no change, not "infinite growth")
 *  - previous === 0 && current > 0    -> null (percentage is undefined/meaningless;
 *      caller should render this as "New" rather than a fabricated number like 100% or Infinity)
 *  - previous === 0 && current < 0    -> null (shouldn't happen for our metrics, but stay safe)
 *  - otherwise                        -> ((current - previous) / |previous|) * 100
 *
 * We intentionally return `null` instead of `Infinity`/`NaN` so JSON.stringify
 * doesn't silently turn Infinity into `null` anyway (which hides the real reason),
 * and so the frontend can distinguish "0% change" from "no comparable baseline".
 */
function pctChange(current, previous) {
  if (typeof current !== "number" || typeof previous !== "number") {
    return null;
  }

  if (Math.abs(previous) < EPSILON) {
    return Math.abs(current) < EPSILON ? 0 : null;
  }

  const change = ((current - previous) / Math.abs(previous)) * 100;
  return Math.round(change * 10) / 10;
}

/**
 * Absolute change (used for ratings — a 0.2-star change is NOT a percentage).
 */
function absoluteChange(current, previous) {
  if (typeof current !== "number" || typeof previous !== "number") {
    return null;
  }
  return Math.round((current - previous) * 10) / 10;
}

/**
 * Trend direction. Treats "0 -> 0" and any exact tie as "neutral" rather than "up".
 * This fixes the original bug where `current >= previous` made ties always read "up".
 */
function getTrend(current, previous) {
  if (typeof current !== "number" || typeof previous !== "number") {
    return "neutral";
  }
  if (Math.abs(current - previous) < EPSILON) return "neutral";
  return current > previous ? "up" : "down";
}

/**
 * Builds the standard stat-card shape used throughout the analytics response.
 * `changeType` makes explicit whether `change` is a percentage or an absolute delta,
 * so the frontend never has to guess (see rating vs revenue in objective #8).
 */
function buildStatField({ label, value, previous, unit, changeType = "percentage" }) {
  const change =
    changeType === "percentage" ? pctChange(value, previous) : absoluteChange(value, previous);

  return {
    label,
    total: value,
    change,
    changeType,
    trend: getTrend(value, previous),
    ...(unit ? { unit } : {}),
  };
}

module.exports = { pctChange, absoluteChange, getTrend, buildStatField };