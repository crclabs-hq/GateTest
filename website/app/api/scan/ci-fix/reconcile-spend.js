'use strict';

// GT-F.104: settle a runner's real usage against its dispatch estimate, through
// the one server spend guard (no second guard).
/* eslint-disable @typescript-eslint/no-require-imports */
const { recordServerSpend } = require('../../../lib/server-spend-guard');
const { usdFor } = require('../../../../../src/core/budget-tracker');

/**
 * GT-F.104: reconcile a dispatch-time estimate against what the runner really
 * spent. The dispatch already booked the estimate; only a SHORTFALL (actual
 * above estimate) is booked here, so the ceiling never leaks. The ledger is
 * append-only and non-negative, so an over-estimate stays booked (the
 * conservative side) and is reported as `overEstimateUsd`, never netted.
 * Missing or non-numeric actuals are `not_checked`, never "reconciled".
 * Ceiling decision: the shortfall is booked even when the daily ceiling is
 * already reached. The runner has ALREADY spent it, so refusing the row would
 * hide real spend and understate the ledger; the ceiling is enforced at dispatch
 * (`checkServerSpend`), not at settlement. Pinned by a test.
 * `sourceEventId` makes a replayed report a no-op (ledger ON CONFLICT).
 * @returns {Promise<{ status: 'reconciled'|'not_checked', reason?: string, bookedUsd: number, overEstimateUsd: number, recorded?: boolean }>}
 */
async function reconcileServerSpend({
  sql, route, model, estimatedInputTokens, estimatedOutputTokens,
  actualInputTokens, actualOutputTokens, sourceEventId, now = new Date(),
} = {}) {
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
  const aIn = num(actualInputTokens);
  const aOut = num(actualOutputTokens);
  if (aIn === null || aOut === null) {
    return { status: 'not_checked', reason: 'actual-usage-missing', bookedUsd: 0, overEstimateUsd: 0 };
  }
  const estUsd = usdFor(model, num(estimatedInputTokens) || 0, num(estimatedOutputTokens) || 0);
  const actUsd = usdFor(model, aIn, aOut);
  const shortIn = Math.max(0, aIn - (num(estimatedInputTokens) || 0));
  const shortOut = Math.max(0, aOut - (num(estimatedOutputTokens) || 0));
  if (shortIn === 0 && shortOut === 0) {
    return { status: 'reconciled', bookedUsd: 0, overEstimateUsd: Math.max(0, estUsd - actUsd) };
  }
  const rec = await recordServerSpend({ sql, route, model, inputTokens: shortIn, outputTokens: shortOut, now, sourceEventId });
  if (!rec.recorded) {
    return { status: 'not_checked', reason: rec.reason || 'write-failed', bookedUsd: 0, overEstimateUsd: 0 };
  }
  return { status: 'reconciled', bookedUsd: rec.usdEstimated || 0, overEstimateUsd: 0, recorded: true };
}

module.exports = { reconcileServerSpend };
