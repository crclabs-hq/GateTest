'use strict';

// GT-F.104: the AI CI fixer's spend arithmetic, one home (Doctrine #4). The
// dispatch route books the worst case (3 attempts, each at the fixer's
// 32 000-char input cap, ~4 chars a token, and 4096-token output cap); the
// reconcile route settles the runner's real usage against it.
const crypto = require('crypto');
const { usdFor } = require('./budget-tracker');
const { runWithAiUsageMeter } = require('./ai-gateway');

const CI_FIX_MAX_ATTEMPTS = 3;
const CI_FIX_ESTIMATED_INPUT_TOKENS = CI_FIX_MAX_ATTEMPTS * 8000;
const CI_FIX_ESTIMATED_OUTPUT_TOKENS = CI_FIX_MAX_ATTEMPTS * 4096;

// A runner can report at most this much for one run (twice the worst case): anything above is
// not believed, so a leaked run token can only ever add one bounded booking.
const CI_FIX_MAX_REPORTED_INPUT_TOKENS = 2 * CI_FIX_ESTIMATED_INPUT_TOKENS;
const CI_FIX_MAX_REPORTED_OUTPUT_TOKENS = 2 * CI_FIX_ESTIMATED_OUTPUT_TOKENS;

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
  if (aIn > CI_FIX_MAX_REPORTED_INPUT_TOKENS || aOut > CI_FIX_MAX_REPORTED_OUTPUT_TOKENS) {
    return { status: 'not_checked', reason: 'actual-usage-implausible', bookedUsd: 0, overEstimateUsd: 0 };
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

/**
 * The runner's credential for ONE run: HMAC(CRON_SECRET, run identity). The
 * dispatch mints it into the workflow inputs, so the runner never holds
 * CRON_SECRET, and a token for one run/sha is refused for any other.
 */
function reconcileToken(secret, runId, headSha) {
  return crypto.createHmac('sha256', String(secret)).update(`ci-fix-reconcile:${runId}:${String(headSha).toLowerCase()}`).digest('hex');
}

function tokenMatches(presented, expected) {
  const a = Buffer.from(String(presented));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Runner side: report the run's measured usage (the gateway's run-scoped meter
 * snapshot, null when no AI call happened) to the reconcile endpoint. Never
 * throws; the answer is `reconciled` or `not_checked` with a reason.
 */
async function postRunnerUsage({ url, token, runId, headSha, usage, fetchImpl = globalThis.fetch } = {}) {
  if (!url || !token || !runId || !headSha) return { status: 'not_checked', reason: 'reconcile-not-configured' };
  if (!/^https:\/\//i.test(url)) return { status: 'not_checked', reason: 'reconcile-url-not-https' };
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: Number(runId), headSha, inputTokens: usage ? usage.inputTokens : 0, outputTokens: usage ? usage.outputTokens : 0 }),
    });
    return res.ok ? { status: 'reconciled' } : { status: 'not_checked', reason: `reconcile-http-${res.status}` };
  } catch (err) { // error-ok — the dispatch already booked the worst case; a lost report never un-books it
    return { status: 'not_checked', reason: `reconcile-unreachable:${err && err.name ? err.name : 'error'}` };
  }
}

/**
 * Runner side: run the fixer inside the gateway's run-scoped meter, then (when the dispatcher
 * handed this run a reconcile URL and token) report what it really used. Returns the fixer's
 * own result untouched; reporting never changes it and never throws.
 */
async function runMetered(runFixer, env, log, fetchImpl) {
  // The run token is for this process only: take it out of the environment the fixer's children inherit.
  const report = { url: env.CI_FIX_RECONCILE_URL, token: env.CI_FIX_RECONCILE_TOKEN };
  delete env.CI_FIX_RECONCILE_URL; delete env.CI_FIX_RECONCILE_TOKEN;
  const { result, usage } = await runWithAiUsageMeter(async (snapshot) => ({ result: await runFixer(), usage: snapshot() }));
  if (report.url) {
    const out = await postRunnerUsage({
      url: report.url, token: report.token,
      runId: env.WORKFLOW_RUN_ID, headSha: env.CI_FIX_HEAD_SHA, usage, fetchImpl,
    });
    log(out.status === 'reconciled' ? 'spend reconciled' : `spend not checked: ${out.reason} (the dispatch estimate stays booked)`);
  }
  return result;
}

module.exports = {
  CI_FIX_ESTIMATED_INPUT_TOKENS, CI_FIX_ESTIMATED_OUTPUT_TOKENS,
  CI_FIX_MAX_REPORTED_INPUT_TOKENS, CI_FIX_MAX_REPORTED_OUTPUT_TOKENS, reconcileServerSpend, reconcileToken, tokenMatches, postRunnerUsage, runMetered,
};
