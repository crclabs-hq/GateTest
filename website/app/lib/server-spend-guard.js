'use strict';

/**
 * Server-key daily spend guard — Usage Doctrine (CLAUDE.md), Meter 3, rule 9.
 *
 * Every automatic caller that spends OUR Anthropic key (as opposed to a
 * customer's BYOK key) — the medic surgeon rung (`medic:surgeon`, which
 * replaced the synchronous `/api/heal/sentry-webhook` diagnosis on
 * 2026-10-24), `/api/watches/tick`, `/api/chat`, `/api/scan/guidance`,
 * `/api/scan/server-fix`, `/api/scan/ci-fix`, the hosted AI review module,
 * the HN reply drafter, the admin AI health probe and watch auto-fix (the
 * `/api/scan/fix` spend it triggers is booked here too) — sits under one
 * daily USD ceiling read from `GATETEST_DAILY_API_BUDGET_USD`. This module is
 * the one definition of that ceiling (Doctrine #4): callers ask
 * `checkServerSpend` before spending and call `recordServerSpend` after a
 * successful call. `/api/scan/fix` is deliberately NOT wired to this guard —
 * it already has its own per-request budget (`budget-tracker.js` /
 * `createTrackerForTier`) which is a different, tighter control.
 *
 * Storage: reuses the existing `usage_events` table (website/app/lib/
 * usage-ledger.js) rather than a new one — no migration needed, every column
 * this module writes already exists. Rows are written under a fixed,
 * non-customer identity (`SERVER_ACCOUNT_KEY`, namespaced `server:`, which
 * `accountKeysForApiKey` never returns) so they are invisible to any
 * customer's own usage dashboard while still going through the ledger's own
 * tested insert (`recordUsage`) and aggregation (`summarizeUsage`) — no new
 * SQL, no second definition of "how usage_events rows are shaped or summed".
 *
 * BYOK requests must never be recorded here (Doctrine #4 — the ceiling
 * protects OUR spend, not the customer's). None of the five wired routes
 * currently accept a customer-supplied Anthropic key, but `recordServerSpend`
 * still takes an `isCustomerKey` flag as a guard-level backstop: passing
 * `true` is a guaranteed no-op, independent of what any call site forgets.
 *
 * Fail-closed rules (never silently spend past a configured ceiling):
 *   - `GATETEST_DAILY_API_BUDGET_USD` unset/empty → NOT CHECKED, zero server-key
 *     AI calls (`allowed: false, reason: 'ceiling-unset'`; D-C, 2026-12-07:
 *     blank is never "unlimited"; the decided value is $10 a day).
 *   - Set but not a positive number → `allowed: false, reason: 'misconfigured'`.
 *   - Set and valid, but no way to read today's spend (no `sql` and no
 *     `DATABASE_URL`, or the ledger query throws) → `allowed: false,
 *     reason: 'ledger-unavailable'`.
 *   - Set, valid, ledger reachable → allowed iff spent-so-far < ceiling.
 */

const {
  recordUsage,
  summarizeUsage,
  ensureSchema,
  modelTierFor,
  startOfUtcDay,
} = require('./usage-ledger');
const { createSpendReservationHelpers } = require('./server-spend-reservation');

// src/core/budget-tracker.js is the engine-side pricing twin — same
// MODEL_PRICING table as website/app/lib/budget-tracker.js
// (tests/budget-tracker-engine-twin.test.js pins them equal), and it already
// exports the exact `usdFor(model, inputTokens, outputTokens)` shape this
// module needs. Requiring across the website/src boundary this direction
// (website -> src/core) is the existing pattern — see e.g.
// website/app/lib/try-fix.js requiring '../../../src/core/shipped-rules'.
const { usdFor, estimateTokens } = require('../../../src/core/budget-tracker');
const { capsForTier, getCurrentTracker } = require('./budget-tracker');
const { FALLBACK_MODEL, callWithRefusalFallback, isRefusalResponse, resolveFallbackModel } = require('./engine-models');

// Never resolves to any customer identity `accountKeysForApiKey` can return
// (those are always `em:`, `apikey:`, `stripe:`, `checkout:`, or `org:`
// prefixed) — so these rows never appear on a customer's own usage report.
const SERVER_ACCOUNT_KEY = 'server:gatetest';

// The usage_events `surface` column is an enum enforced by
// usage-ledger.js's normalizeUsageEvent (SURFACES); this module must not add
// a new value (Doctrine #4 — one definition, and usage-ledger.js's write
// path is off-limits here). 'api' is the closest existing fit — hosted work
// GateTest itself triggered, not a customer-facing scan surface — and which
// value is picked has no effect on correctness: checkServerSpend filters by
// account_key, not surface.
const SERVER_SURFACE = 'api';

function toMicros(usd) {
  const n = Number(usd);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1e6) : 0;
}

/** Parse GATETEST_DAILY_API_BUDGET_USD. Empty/unset is `unset` (refused), never "no ceiling". */
function parseCeilingUsd() {
  const raw = process.env.GATETEST_DAILY_API_BUDGET_USD;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return { valid: false, unset: true };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) return { valid: false };
  return { valid: true, usd: n };
}

/** Build a sql client from DATABASE_URL, or null if that isn't possible. */
function tryDefaultSql() {
  if (!process.env.DATABASE_URL) return null;
  try {
    const { createSql } = require('./db-driver');
    return createSql(process.env.DATABASE_URL);
  } catch {
    return null;
  }
}

/**
 * Check whether a server-key AI call is allowed right now.
 *
 * @param {{ sql?: Function, now?: Date }} [opts]
 * @returns {Promise<{ allowed: boolean, spentMicros: number, ceilingMicros: number|null, reason: string }>}
 */
async function checkServerSpend({ sql, now = new Date() } = {}) {
  const ceiling = parseCeilingUsd();

  if (!ceiling.valid) {
    // Fail closed — an unset or unparsable ceiling must not be read as "no ceiling".
    return { allowed: false, spentMicros: 0, ceilingMicros: null, reason: ceiling.unset ? 'ceiling-unset' : 'misconfigured' };
  }

  const ceilingMicros = toMicros(ceiling.usd);
  const dbSql = sql || tryDefaultSql();
  if (!dbSql) {
    return { allowed: false, spentMicros: 0, ceilingMicros, reason: 'ledger-unavailable' };
  }

  let spentMicros;
  try {
    const from = startOfUtcDay(now);
    const summary = await summarizeUsage(dbSql, SERVER_ACCOUNT_KEY, { from, to: now });
    spentMicros = toMicros(summary.totals.usdEstimated);
  } catch (err) {
    // error-ok — can't prove we're under the ceiling, so fail closed rather
    // than silently letting spend continue (Forbidden #16).
    console.warn('[server-spend-guard] checkServerSpend: ledger query failed (failing closed):', err && err.message ? err.message : err);
    return { allowed: false, spentMicros: 0, ceilingMicros, reason: 'ledger-unavailable' };
  }

  const allowed = spentMicros < ceilingMicros;
  return { allowed, spentMicros, ceilingMicros, reason: allowed ? 'ok' : 'daily-budget-reached' };
}

// One definition of how a refused check is worded and coded (Doctrine #4), so
// every caller that skips its AI step says the same honest thing: the AI step
// was NOT CHECKED, the deterministic work still ran (Forbidden #25).
const NOT_CHECKED = {
  'daily-budget-reached': { code: 'daily_budget_reached', message: 'not checked: daily AI budget reached' },
  'ceiling-unset': { code: 'budget_ceiling_unset', message: 'not checked: daily AI budget ceiling is not set' },
  misconfigured: { code: 'budget_misconfigured', message: 'not checked: daily AI budget is misconfigured' },
  'ledger-unavailable': { code: 'budget_ledger_unavailable', message: 'not checked: daily AI budget could not be read' },
  'tier-budget-exceeded': { code: 'tier_budget_exceeded', message: 'not checked: tier AI budget cap reached' },
  'tier-token-cap-exceeded': { code: 'tier_token_cap_exceeded', message: 'not checked: tier AI token cap reached' },
  'tier-cap-misconfigured': { code: 'tier_cap_misconfigured', message: 'not checked: tier AI budget cap is misconfigured' },
  'tier-spend-invalid': { code: 'tier_spend_invalid', message: 'not checked: tier AI spend could not be verified' },
  'invalid-estimate': { code: 'budget_estimate_invalid', message: 'not checked: AI spend estimate is invalid' },
  'invalid-reservation-ttl': { code: 'budget_ttl_invalid', message: 'not checked: AI spend reservation TTL is invalid' },
  'request-id-conflict': { code: 'budget_reservation_conflict', message: 'not checked: AI spend reservation id conflicted' },
  'actual-usage-implausible': { code: 'actual_usage_implausible', message: 'not checked: reported AI usage is above any real run' },
  'actual-usage-missing': { code: 'actual-usage-missing', message: 'not checked: actual AI usage was not reported' },
  'reservation-already-settled': { code: 'budget_reservation_settled', message: 'not checked: AI spend reservation id already settled' },
};

/**
 * Wording and machine code for a refused `checkServerSpend` answer.
 * @param {{ allowed?: boolean, reason?: string }} check
 * @returns {{ code: string, message: string }}
 */
function describeNotChecked(check) {
  const known = check && NOT_CHECKED[check.reason];
  return known || { code: 'budget_not_verified', message: 'not checked: daily AI budget could not be verified' };
}

/**
 * Record one server-key AI call against today's ceiling. Best-effort and
 * never throws — a ledger outage must not fail the response that already
 * succeeded (same contract as usage-ledger's recordUsageIfConfigured).
 *
 * @param {{
 *   sql?: Function,
 *   route: string,
 *   model: string,
 *   inputTokens: number,
 *   outputTokens: number,
 *   now?: Date,
 *   isCustomerKey?: boolean,
 * }} opts
 * @returns {Promise<{ recorded: boolean, reason?: string, id?: number|null, usdEstimated?: number }>}
 */
async function recordServerSpend({
  sql,
  route,
  model,
  inputTokens,
  outputTokens,
  actualCostUsd,
  actualUsd,
  now = new Date(),
  isCustomerKey = false,
  sourceEventId,
} = {}) {
  // Guard-level backstop: a BYOK call must never count against OUR ceiling,
  // regardless of what any call site does or forgets (Doctrine #4).
  if (isCustomerKey) return { recorded: false, reason: 'byok' };

  const dbSql = sql || tryDefaultSql();
  if (!dbSql) return { recorded: false, reason: 'ledger-unavailable' };

  const inTok = Number(inputTokens) > 0 ? Math.round(Number(inputTokens)) : 0;
  const outTok = Number(outputTokens) > 0 ? Math.round(Number(outputTokens)) : 0;
  const rawUsd = actualCostUsd !== undefined && actualCostUsd !== null && actualCostUsd !== ''
    ? actualCostUsd
    : (actualUsd !== undefined && actualUsd !== null && actualUsd !== '' ? actualUsd : undefined);
  const parsedUsd = rawUsd !== undefined ? Number(rawUsd) : NaN;
  const usdEstimated = Number.isFinite(parsedUsd) && parsedUsd >= 0
    ? Math.round(parsedUsd * 1e6) / 1e6
    : usdFor(model, inTok, outTok);

  try {
    const { id } = await recordUsage(dbSql, {
      accountKey: SERVER_ACCOUNT_KEY,
      surface: SERVER_SURFACE,
      suite: typeof route === 'string' && route.trim() ? route.trim().slice(0, 40) : null,
      aiCalls: 1,
      tokensIn: inTok,
      tokensOut: outTok,
      usdEstimated,
      keyOwner: 'gatetest',
      modelTier: modelTierFor(model),
      occurredAt: now,
      sourceEventId,
    });
    return { recorded: true, id, usdEstimated };
  } catch (err) {
    // error-ok — observability write only; the AI call already happened and
    // already returned to the customer, so this must never throw upward.
    console.warn('[server-spend-guard] recordServerSpend: write failed (continuing):', err && err.message ? err.message : err);
    return { recorded: false, reason: 'write-failed' };
  }
}

// Which `/api/scan/fix` runs are OUR automatic spend. A customer's paid fix has
// its own per-request tier budget and was paid for; it never counts toward the
// daily ceiling (Meter 3, rule 9: only automatic callers are under it), or one
// paid Forensic fix could pause chat, medic and watches for the day. The one
// automatic caller is the watch tick, which authenticates with the admin token
// and names itself in this header. The header alone never counts: the request
// must ALSO have passed the admin check, so a client cannot set it.
const AUTOMATIC_CALLER_HEADER = 'x-gatetest-caller';
const WATCH_AUTO_FIX_CALLER = 'watch-auto-fix';

/**
 * @param {{ isAdmin: boolean, headers?: { get?: (name: string) => string|null } }} req
 * @returns {boolean}
 */
function isAutomaticFixCaller({ isAdmin, headers } = {}) {
  if (isAdmin !== true || !headers || typeof headers.get !== 'function') return false;
  return headers.get(AUTOMATIC_CALLER_HEADER) === WATCH_AUTO_FIX_CALLER;
}

// Whether the run in progress is a verified PAID run. Set only by server code,
// after payment (or a paid entitlement) has been verified, with `withPaidRun`;
// it travels with the async call stack, so nothing a caller puts in a request
// body, header or module context can set it. Every run that is not wrapped,
// whatever its tier name, is unpaid: it is gated by the daily ceiling and its
// spend is booked (Meter 3, rule 9). A paid run is never gated by, or booked
// on, the ceiling: the customer gets what they paid for. What bounds a paid
// run is its entry point's own limit, where it has one (the fix route's
// per-request tier budget, the review's fixed file and token caps); an
// admin-issued paid API key has no per-key AI budget on the API routes.
const paidRun = new (require('node:async_hooks').AsyncLocalStorage)();

/** Run `fn` as a paid run (`paid === true`) or explicitly as an unpaid one. */
function withPaidRun(paid, fn) {
  return paidRun.run({ paid: paid === true }, fn);
}

/** True only inside `withPaidRun(true, …)`. */
function isPaidRun() {
  const store = paidRun.getStore();
  return Boolean(store) && store.paid === true;
}

// What has already been booked for one fix run (keyed by its budget tracker),
// so the normal path and the outer BUDGET_EXCEEDED catch of the same request
// can both call bookFixSpend without booking one snapshot twice. A later call
// books only what the tracker has spent SINCE the last booking.
const bookedByRun = new WeakMap();

/**
 * Book one fix run's tokens on the server account, only when it is automatic
 * and on our key. A paid customer fix and BYOK are no-ops (reason says which).
 * `run` is the run's tracker object: repeat calls for it book only the delta.
 * Never throws (recordServerSpend never does).
 */
async function bookFixSpend({ sql, automatic, snap, model, run } = {}) {
  if (automatic !== true) return { recorded: false, reason: 'not-automatic' };
  if (!snap || !(Number(snap.callCount) > 0)) return { recorded: false, reason: 'no-calls' };
  const prior = (run && typeof run === 'object' && bookedByRun.get(run)) || { calls: 0, input: 0, output: 0 };
  const input = (Number(snap.inputTokens) || 0) - prior.input;
  const output = (Number(snap.outputTokens) || 0) - prior.output;
  if (!(input > 0) && !(output > 0)) return { recorded: false, reason: 'already-booked' };
  const out = await recordServerSpend({
    sql,
    route: '/api/scan/fix',
    model,
    inputTokens: Math.max(0, input),
    outputTokens: Math.max(0, output),
    isCustomerKey: Boolean(snap.byok),
  });
  // Remember what was booked only once the ledger took it, so a failed write
  // is retried by the next call for the same run instead of being lost.
  if (out && out.recorded && run && typeof run === 'object') {
    bookedByRun.set(run, { calls: Number(snap.callCount), input: input + prior.input, output: output + prior.output });
  }
  return out;
}

function extractUsageTokens(response, fallbackInputTokens = 0) {
  const data = response && typeof response === 'object' && response.data && typeof response.data === 'object' ? response.data : response;
  const usage = data && typeof data === 'object' ? data.usage : null;
  const baseIn = Math.max(0, Math.round(Number(fallbackInputTokens) || 0));
  if (usage && typeof usage === 'object' && (Number.isFinite(Number(usage.input_tokens)) || Number.isFinite(Number(usage.output_tokens)))) {
    const i = Number(usage.input_tokens);
    const o = Number(usage.output_tokens);
    return { inputTokens: Number.isFinite(i) && i > 0 ? Math.round(i) : baseIn, outputTokens: Number.isFinite(o) && o > 0 ? Math.round(o) : 0 };
  }
  const content = data && typeof data === 'object' ? data.content : null;
  const text = Array.isArray(content)
    ? content.filter((b) => b && typeof b.text === 'string').map((b) => b.text).join('\n')
    : (typeof data === 'string' ? data : (data && typeof data.text === 'string' ? data.text : ''));
  return { inputTokens: baseIn, outputTokens: estimateTokens(text) };
}

/** Enforce tier spend/token caps and daily server-key ceiling BEFORE retrying on `FALLBACK_MODEL`. Fails closed. */
async function checkFallbackSpendBudget({
  tier, tierCapUsd, tracker, spentUsd, estimatedInputTokens = 0, estimatedOutputTokens,
  maxOutputTokens = 0, fallbackModel = FALLBACK_MODEL, sql, now = new Date(),
  isCustomerKey = false, skipDailyCheck = false,
} = {}) {
  const deny = (reason, spentMicros = 0, projectedMicros = 0, tierCapMicros = null, dailyCheck = null) =>
    ({ allowed: false, reason, spentMicros, projectedMicros, tierCapMicros, dailyCheck });
  if (tierCapUsd !== undefined && (!Number.isFinite(Number(tierCapUsd)) || Number(tierCapUsd) <= 0)) return deny('tier-cap-misconfigured');

  const activeTracker = tracker || getCurrentTracker();
  const byok = Boolean(isCustomerKey || (activeTracker && activeTracker.byok));
  const estIn = Number(estimatedInputTokens) > 0 ? Math.round(Number(estimatedInputTokens)) : 0;
  const rawOut = estimatedOutputTokens !== undefined ? estimatedOutputTokens : maxOutputTokens;
  const estOut = Number(rawOut) > 0 ? Math.round(Number(rawOut)) : 0;
  const projectedMicros = toMicros(usdFor(fallbackModel, estIn, estOut));

  if (activeTracker) {
    const tSpent = toMicros(activeTracker.estimatedUsd());
    const tCap = Number.isFinite(activeTracker.maxUsd) ? toMicros(activeTracker.maxUsd) : null;
    if (activeTracker.aborted) return deny('tier-budget-exceeded', tSpent, projectedMicros, tCap);
    if (Number.isFinite(activeTracker.maxTokens) && (activeTracker.inputTokens + activeTracker.outputTokens + estIn + estOut) > activeTracker.maxTokens) {
      return deny('tier-token-cap-exceeded', tSpent, projectedMicros, tCap);
    }
  }

  let tierCapMicros = null;
  let spentMicros = 0;
  if (!byok) {
    const key = typeof tier === 'string' ? tier.trim().toLowerCase() : '';
    const capUsd = tierCapUsd !== undefined
      ? Number(tierCapUsd)
      : (activeTracker && Number.isFinite(activeTracker.maxUsd) ? activeTracker.maxUsd : capsForTier(key === 'forensic' ? 'nuclear' : key).maxUsd);
    tierCapMicros = toMicros(capUsd);
    const currentSpentUsd = spentUsd !== undefined ? Number(spentUsd) : (activeTracker ? activeTracker.estimatedUsd() : 0);
    if (!Number.isFinite(currentSpentUsd) || currentSpentUsd < 0) return deny('tier-spend-invalid', 0, projectedMicros, tierCapMicros);
    spentMicros = toMicros(currentSpentUsd);
    if (spentMicros >= tierCapMicros || (spentMicros + projectedMicros) > tierCapMicros) {
      return deny('tier-budget-exceeded', spentMicros, projectedMicros, tierCapMicros);
    }
  }

  let dailyCheck = null;
  if (!byok && !isPaidRun() && !skipDailyCheck) {
    dailyCheck = await checkServerSpend({ sql, now });
    if (!dailyCheck.allowed) return deny(dailyCheck.reason, spentMicros, projectedMicros, tierCapMicros, dailyCheck);
    if (dailyCheck.ceilingMicros !== null && (dailyCheck.spentMicros + projectedMicros) > dailyCheck.ceilingMicros) {
      return deny('daily-budget-reached', spentMicros, projectedMicros, tierCapMicros, dailyCheck);
    }
  }
  return { allowed: true, reason: 'ok', spentMicros, projectedMicros, tierCapMicros, dailyCheck };
}

/** Invoke `primaryModel` and on refusal retry ONCE on `FALLBACK_MODEL` under tier + daily spend caps with a ledger row. */
async function executeWithFallbackRetry({
  primaryModel, fallbackModel = FALLBACK_MODEL, invoke, route = 'fallback-retry',
  tier, tierCapUsd, tracker, spentUsd, prompt = '', estimatedInputTokens, estimatedOutputTokens,
  maxOutputTokens = 0, sql, now = new Date(), isCustomerKey = false, skipDailyCheck = false,
  recordLedger = true, detectRefusal = isRefusalResponse, atomicReserve = false,
} = {}) {
  const activeTracker = tracker || getCurrentTracker();
  const byok = Boolean(isCustomerKey || (activeTracker && activeTracker.byok));
  const promptIn = estimatedInputTokens !== undefined ? Math.max(0, Math.round(Number(estimatedInputTokens) || 0)) : estimateTokens(prompt);
  const callsBeforePrimary = activeTracker ? activeTracker.callCount : 0;
  let callsBeforeFallback = callsBeforePrimary;
  let fallbackReservation = null;
  const targetFallback = fallbackModel !== undefined ? fallbackModel : resolveFallbackModel(primaryModel);

  return callWithRefusalFallback({
    primaryModel,
    fallbackModel: targetFallback,
    detectRefusal,
    invoke: async (model, meta) => {
      if (meta.isFallback && activeTracker) callsBeforeFallback = activeTracker.callCount;
      try {
        return await invoke(model, meta);
      } catch (err) {
        if (meta.isFallback && fallbackReservation && fallbackReservation.reserved) {
          await releaseSpend({ sql, reservationId: fallbackReservation.reservationId, reason: 'fallback-failed' });
          fallbackReservation = null;
        }
        throw err;
      }
    },
    checkBudget: async ({ primaryResponse }) => {
      const pUsage = extractUsageTokens(primaryResponse, promptIn);
      let effectiveSpent = spentUsd;
      if (activeTracker && activeTracker.callCount === callsBeforePrimary && primaryResponse) activeTracker.record(prompt || '', primaryResponse, primaryModel);
      else if (effectiveSpent !== undefined && primaryResponse) effectiveSpent = Number(effectiveSpent) + usdFor(primaryModel, pUsage.inputTokens, pUsage.outputTokens);
      const check = await checkFallbackSpendBudget({
        tier, tierCapUsd, tracker: activeTracker, spentUsd: effectiveSpent,
        estimatedInputTokens: estimatedInputTokens !== undefined ? promptIn : (pUsage.inputTokens || promptIn),
        estimatedOutputTokens, maxOutputTokens, fallbackModel: targetFallback, sql, now, isCustomerKey: byok,
        skipDailyCheck: skipDailyCheck || atomicReserve,
      });
      if (!check.allowed || !atomicReserve || byok || isPaidRun() || skipDailyCheck) return check;
      const trimmed = typeof route === 'string' && route.trim() ? route.trim() : 'fallback-retry';
      const res = await reserveSpend({
        sql, route: trimmed.endsWith(':fallback') ? trimmed : `${trimmed}:fallback`, model: targetFallback,
        estimatedMicros: Math.max(1, check.projectedMicros || 1), now, isCustomerKey: byok,
      });
      if (!res.allowed) return { ...check, allowed: false, reason: res.reason, dailyCheck: res };
      fallbackReservation = res;
      return { ...check, dailyCheck: res };
    },
    onFallbackResult: async ({ fallbackModel: usedModel, fallbackResponse }) => {
      const usage = extractUsageTokens(fallbackResponse, promptIn);
      if (activeTracker && activeTracker.callCount === callsBeforeFallback && fallbackResponse) activeTracker.record(prompt || '', fallbackResponse, usedModel);
      const trimmed = typeof route === 'string' && route.trim() ? route.trim() : 'fallback-retry';
      const fallbackRoute = trimmed.endsWith(':fallback') ? trimmed : `${trimmed}:fallback`;
      const baseRow = { model: usedModel, route: fallbackRoute, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
      if (fallbackReservation && fallbackReservation.reserved) {
        const res = fallbackReservation;
        fallbackReservation = null;
        const settled = await settleSpend({
          sql, reservationId: res.reservationId, route: fallbackRoute, model: usedModel,
          inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, now, isCustomerKey: byok,
        });
        return { recorded: settled.settled, ...settled, ...baseRow, usdEstimated: settled.usdEstimated !== undefined ? settled.usdEstimated : usdFor(usedModel, usage.inputTokens, usage.outputTokens) };
      }
      if (recordLedger === false) return { recorded: false, reason: 'ledger-disabled', ...baseRow, usdEstimated: usdFor(usedModel, usage.inputTokens, usage.outputTokens) };
      const rec = await recordServerSpend({ sql, route: fallbackRoute, model: usedModel, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, now, isCustomerKey: byok });
      return { ...rec, ...baseRow, usdEstimated: rec.usdEstimated !== undefined ? rec.usdEstimated : usdFor(usedModel, usage.inputTokens, usage.outputTokens) };
    },
  });
}

const {
  reserveSpend, settleSpend, releaseSpend, withReservedSpend,
  reserveServerSpend, settleServerSpend, releaseServerSpend, withServerSpendReservation,
  DEFAULT_RESERVATION_TTL_MS,
} = createSpendReservationHelpers({
  SERVER_ACCOUNT_KEY, SERVER_SURFACE, toMicros, parseCeilingUsd, tryDefaultSql,
  isPaidRun, recordUsage, summarizeUsage, ensureSchema, modelTierFor, startOfUtcDay,
});

module.exports = {
  SERVER_ACCOUNT_KEY,
  AUTOMATIC_CALLER_HEADER,
  WATCH_AUTO_FIX_CALLER,
  DEFAULT_RESERVATION_TTL_MS,
  isAutomaticFixCaller,
  bookFixSpend,
  withPaidRun,
  isPaidRun,
  checkServerSpend,
  recordServerSpend,
  reserveSpend,
  settleSpend,
  releaseSpend,
  withReservedSpend,
  reserveServerSpend,
  settleServerSpend,
  releaseServerSpend,
  withServerSpendReservation,
  describeNotChecked,
  checkFallbackSpendBudget,
  executeWithFallbackRetry,
};
