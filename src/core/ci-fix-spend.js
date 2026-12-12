'use strict';

// GT-F.104: the AI CI fixer's spend arithmetic, one home (Doctrine #4). The
// dispatch route books the worst case; the reconcile route settles the runner's
// real usage against it. The worst case is 4 model calls (`diagnose` plus 3 fix
// attempts), each at the fixer's 32 000-char input cap (dense code is ~2.5 chars a
// token) and 4096-token output cap. The estimate and the report cap both come from these.
const crypto = require('crypto');
const { usdFor } = require('./budget-tracker');
const { runWithAiUsageMeter } = require('./ai-gateway');

const CI_FIX_MAX_CALLS = 4;
const CI_FIX_INPUT_CHARS_PER_CALL = 32000;
const CI_FIX_CHARS_PER_TOKEN = 2.5;
const CI_FIX_OUTPUT_TOKENS_PER_CALL = 4096;
const CI_FIX_ESTIMATED_INPUT_TOKENS = CI_FIX_MAX_CALLS * Math.ceil(CI_FIX_INPUT_CHARS_PER_CALL / CI_FIX_CHARS_PER_TOKEN);
const CI_FIX_ESTIMATED_OUTPUT_TOKENS = CI_FIX_MAX_CALLS * CI_FIX_OUTPUT_TOKENS_PER_CALL;

// A runner can be believed for at most this much for one run (twice the worst case). Above it
// the capped amount is booked and the answer says so, so spend never silently leaves the ledger
// and a leaked run token can only ever add one bounded booking.
const CI_FIX_MAX_REPORTED_INPUT_TOKENS = 2 * CI_FIX_ESTIMATED_INPUT_TOKENS;
const CI_FIX_MAX_REPORTED_OUTPUT_TOKENS = 2 * CI_FIX_ESTIMATED_OUTPUT_TOKENS;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

/**
 * Settle a runner's real usage against its dispatch estimate. Only a SHORTFALL
 * (actual above estimate) is booked, through the injected `recordServerSpend`
 * (the one server guard); an over-estimate stays booked and is reported as
 * `overEstimateUsd`. The shortfall is booked even at the daily ceiling: the
 * spend already happened, and the ceiling is enforced at dispatch. Missing or
 * non-numeric actuals are `not_checked`; usage above the believable cap is booked at the cap and flagged `capped`. `sourceEventId` makes a replay a no-op.
 */
async function reconcileServerSpend({
  recordServerSpend, route, model, estimatedInputTokens, estimatedOutputTokens,
  actualInputTokens, actualOutputTokens, sourceEventId,
} = {}) {
  const rawIn = num(actualInputTokens);
  const rawOut = num(actualOutputTokens);
  if (rawIn === null || rawOut === null) {
    return { status: 'not_checked', reason: 'actual-usage-missing', bookedUsd: 0, overEstimateUsd: 0 };
  }
  const aIn = Math.min(rawIn, CI_FIX_MAX_REPORTED_INPUT_TOKENS);
  const aOut = Math.min(rawOut, CI_FIX_MAX_REPORTED_OUTPUT_TOKENS);
  const capped = aIn !== rawIn || aOut !== rawOut;
  const eIn = num(estimatedInputTokens) || 0;
  const eOut = num(estimatedOutputTokens) || 0;
  const shortIn = Math.max(0, aIn - eIn);
  const shortOut = Math.max(0, aOut - eOut);
  if (shortIn === 0 && shortOut === 0) {
    return { status: 'reconciled', bookedUsd: 0, overEstimateUsd: Math.max(0, usdFor(model, eIn, eOut) - usdFor(model, aIn, aOut)), capped };
  }
  const rec = await recordServerSpend({ route, model, inputTokens: shortIn, outputTokens: shortOut, sourceEventId });
  if (!rec.recorded) {
    return { status: 'not_checked', reason: rec.reason || 'write-failed', bookedUsd: 0, overEstimateUsd: 0 };
  }
  return { status: 'reconciled', bookedUsd: rec.usdEstimated || 0, overEstimateUsd: 0, recorded: true, capped };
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
  let usage = null;
  try {
    return await runWithAiUsageMeter(async (snapshot) => {
      try { return await runFixer(); } finally { usage = snapshot(); }
    });
  } finally {
    await reportUsage(report, env, usage, log, fetchImpl);
  }
}

async function reportUsage(report, env, usage, log, fetchImpl) {
  try {
    if (!report.url) return;
    const out = await postRunnerUsage({
      url: report.url, token: report.token,
      runId: env.WORKFLOW_RUN_ID, headSha: env.CI_FIX_HEAD_SHA, usage, fetchImpl,
    });
    log(out.status === 'reconciled' ? 'spend reconciled' : `spend not checked: ${out.reason} (the dispatch estimate stays booked)`);
  } catch (err) { // error-ok — a failed report must never mask the fixer's own result or error
    log(`spend not checked: report-failed:${err && err.name ? err.name : 'error'} (the dispatch estimate stays booked)`);
  }
}

module.exports = {
  CI_FIX_ESTIMATED_INPUT_TOKENS, CI_FIX_ESTIMATED_OUTPUT_TOKENS,
  CI_FIX_MAX_REPORTED_INPUT_TOKENS, CI_FIX_MAX_REPORTED_OUTPUT_TOKENS, reconcileServerSpend, reconcileToken, tokenMatches, postRunnerUsage, runMetered,
};
