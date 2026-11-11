const { roundMoney } = require("../utils/money");

/**
 * WALLET / LEDGER SEMANTICS
 * =========================
 * The original code did:
 *   settled  = sum(credit) - sum(debit) WHERE status = 'success'
 *   pending  = sum(credit) - sum(debit) WHERE status = 'pending'
 *   balance  = settled
 *   available = balance - max(pending, 0)
 *
 * Problems with this:
 *
 * 1. `pending` conflates two very different things:
 *      - pending CREDITS (e.g. an order payment still clearing) which should
 *        NOT reduce available balance — if anything they might one day increase it.
 *      - pending DEBITS (e.g. a withdrawal the vendor requested but which hasn't
 *        settled yet) which SHOULD reduce available balance, because that money
 *        is earmarked to leave and the vendor should not be able to spend it twice.
 *    `max(pending, 0)` only partially compensates for this and produces wrong
 *    numbers whenever pending debits and pending credits coexist.
 *
 * 2. Failed transactions: if a `status: 'failed'` transaction was ever counted
 *    as settled (e.g. a race where a debit was optimistically marked pending
 *    then failed), the group-by on `status` correctly excludes it from `settled`
 *    since we only look at `status: 'success'` — this part is fine as long as
 *    failed transactions are always written with `status: 'failed'` and never
 *    left as `'success'` after failure. This needs application-level guarantee,
 *    not something fixable in this aggregation alone.
 *
 * 3. Refunds/chargebacks: if these are modeled as `type: 'debit', status: 'success'`
 *    transactions against the vendor, the existing sum already nets them out
 *    correctly (debit subtracts). The important requirement is that refunds are
 *    NEVER modeled as deleting/mutating the original order's credit transaction —
 *    they must be their own ledger entries, or history becomes unauditable.
 *
 * 4. Negative available balance: the original code does not prevent `available`
 *    from going negative if pending debits exceed settled balance. That's
 *    correct behavior to *report* (it can legitimately happen e.g. after a
 *    chargeback) — the bug would be to clamp it to 0, which would hide a real
 *    problem. We keep it unclamped and let the caller / UI decide how to warn.
 *
 * RECOMMENDATION (see write-up section 6 for full detail):
 *   Short term (this PR): fix the aggregation to separate pending credits from
 *   pending debits, and compute `available = settledBalance - pendingDebits`.
 *   This is a correctness fix, not an architecture change, and is safe to ship.
 *
 *   Medium/long term: introduce a `Wallet` document that stores `balance`,
 *   `availableBalance`, `pendingBalance` as running totals updated
 *   transactionally (Mongo session) whenever a `Transaction` is written, so we
 *   stop recomputing the vendor's *entire* transaction history on every
 *   dashboard load. The `Transaction` collection remains the source-of-truth
 *   ledger for audits; `Wallet` is a materialized, always-consistent cache of it.
 */

/**
 * Computes settled balance, pending breakdown, and available balance from a
 * transaction-status/type grouping.
 *
 * @param {Array<{_id: string, type: 'credit'|'debit', net: number}>} groups
 *   Output of an aggregation grouped by {status, type} — see
 *   transaction.repository.js#walletBreakdown for the exact shape.
 */
function computeWalletSummary(groups) {
  let settledBalance = 0;
  let pendingCredits = 0;
  let pendingDebits = 0;

  for (const g of groups) {
    const amount = g.net || 0;
    if (g.status === "success") {
      settledBalance += amount;
    } else if (g.status === "pending") {
      if (g.type === "credit") pendingCredits += amount;
      else pendingDebits += amount;
    }
    // status === 'failed' (or any other non-success/pending status) is
    // intentionally excluded from every total — failed transactions never
    // affect balance, settled or otherwise.
  }

  const balance = roundMoney(settledBalance);
  const pending = roundMoney(pendingCredits - pendingDebits);
  // Available = what the vendor could withdraw right now. Money tied up in a
  // pending withdrawal is not available; money still clearing (pending credit)
  // is also not available yet, because it hasn't settled.
  const available = roundMoney(settledBalance - pendingDebits);

  return { balance, pending, available, pendingCredits: roundMoney(pendingCredits), pendingDebits: roundMoney(pendingDebits) };
}

module.exports = { computeWalletSummary };