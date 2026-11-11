/**
 * Money helpers.
 *
 * IMPORTANT: this file assumes amounts are currently stored as JS Numbers
 * representing NGN major units (e.g. 1250.50), matching the existing schema.
 * See the "Money precision" section of the writeup for why/when to migrate
 * to integer kobo. These helpers are written so that migration later only
 * requires changing `toDisplay`/`fromMinorUnits`, not every call site.
 */

/** Round to 2 decimal places safely (avoids classic float artifacts like 0.1+0.2). */
function roundMoney(amount) {
  if (typeof amount !== "number" || Number.isNaN(amount)) return 0;
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

/** Convert a stored NGN major-unit float to display form (2dp, no float drift). */
function toDisplay(amount) {
  return roundMoney(amount);
}

/** Convert kobo (integer) -> naira (float) — used only post-migration. */
function fromMinorUnits(kobo) {
  return roundMoney(kobo / 100);
}

/** Convert naira (float) -> kobo (integer) — used only post-migration. */
function toMinorUnits(naira) {
  return Math.round(naira * 100);
}

module.exports = { roundMoney, toDisplay, fromMinorUnits, toMinorUnits };