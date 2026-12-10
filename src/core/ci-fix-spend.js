'use strict';

// GT-F.104: the AI CI fixer's spend arithmetic, one home (Doctrine #4). The
// dispatch route books the worst case (3 attempts, each at the fixer's
// 32 000-char input cap, ~4 chars a token, and 4096-token output cap); the
// reconcile route settles the runner's real usage against it.
const { usdFor } = require('./budget-tracker');

const CI_FIX_MAX_ATTEMPTS = 3;
const CI_FIX_ESTIMATED_INPUT_TOKENS = CI_FIX_MAX_ATTEMPTS * 8000;
const CI_FIX_ESTIMATED_OUTPUT_TOKENS = CI_FIX_MAX_ATTEMPTS * 4096;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

/**
 * Settle a runner's real usage against its dispatch estimate. Only a SHORTFALL
 * (actual above estimate) is booked, through the injected `recordServerSpend`
 * (the one server guard); an over-estimate stays booked and is reported as
 * `overEstimateUsd`. The shortfall is booked even at the daily ceiling: the
 * spend already happened, and the ceiling is enforced at dispatch. Missing or
 * non-numeric actuals are `not_checked`. `sourceEventId` makes a replay a no-op.
 */
async function reconcileServerSpend({
  recordServerSpend, route, model, estimatedInputTokens, estimatedOutputTokens,
  actualInputTokens, actualOutputTokens, sourceEventId,
} = {}) {
  const aIn = num(actualInputTokens);
  const aOut = num(actualOutputTokens);
  if (aIn === null || aOut === null) {
    return { status: 'not_checked', reason: 'actual-usage-missing', bookedUsd: 0, overEstimateUsd: 0 };
  }
  const eIn = num(estimatedInputTokens) || 0;
  const eOut = num(estimatedOutputTokens) || 0;
  const shortIn = Math.max(0, aIn - eIn);
  const shortOut = Math.max(0, aOut - eOut);
  if (shortIn === 0 && shortOut === 0) {
    return { status: 'reconciled', bookedUsd: 0, overEstimateUsd: Math.max(0, usdFor(model, eIn, eOut) - usdFor(model, aIn, aOut)) };
  }
  const rec = await recordServerSpend({ route, model, inputTokens: shortIn, outputTokens: shortOut, sourceEventId });
  if (!rec.recorded) {
    return { status: 'not_checked', reason: rec.reason || 'write-failed', bookedUsd: 0, overEstimateUsd: 0 };
  }
  return { status: 'reconciled', bookedUsd: rec.usdEstimated || 0, overEstimateUsd: 0, recorded: true };
}

module.exports = { CI_FIX_ESTIMATED_INPUT_TOKENS, CI_FIX_ESTIMATED_OUTPUT_TOKENS, reconcileServerSpend };
