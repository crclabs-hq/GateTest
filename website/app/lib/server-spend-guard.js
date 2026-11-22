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
 *   - `GATETEST_DAILY_API_BUDGET_USD` unset/empty → guard disabled entirely
 *     (`allowed: true, reason: 'not-configured'`).
 *   - Set but not a positive number → `allowed: false, reason: 'misconfigured'`.
 *   - Set and valid, but no way to read today's spend (no `sql` and no
 *     `DATABASE_URL`, or the ledger query throws) → `allowed: false,
 *     reason: 'ledger-unavailable'`.
 *   - Set, valid, ledger reachable → allowed iff spent-so-far < ceiling.
 */

const {
  recordUsage,
  recordUsageIfConfigured,
  summarizeUsage,
  modelTierFor,
  startOfUtcDay,
} = require('./usage-ledger');

// src/core/budget-tracker.js is the engine-side pricing twin — same
// MODEL_PRICING table as website/app/lib/budget-tracker.js
// (tests/budget-tracker-engine-twin.test.js pins them equal), and it already
// exports the exact `usdFor(model, inputTokens, outputTokens)` shape this
// module needs. Requiring across the website/src boundary this direction
// (website -> src/core) is the existing pattern — see e.g.
// website/app/lib/try-fix.js requiring '../../../src/core/shipped-rules'.
const { usdFor, priceFor } = require('../../../src/core/budget-tracker');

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

/** Parse GATETEST_DAILY_API_BUDGET_USD. Empty/unset is "off", not zero. */
function parseCeilingUsd() {
  // off-by-default: 2026-11-19 money on our key (class d): unset means no ceiling, and the ceiling amount is Craig's decision
  const raw = process.env.GATETEST_DAILY_API_BUDGET_USD;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return { configured: false };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) return { configured: true, valid: false };
  return { configured: true, valid: true, usd: n };
}

/** Build a sql client from DATABASE_URL, or null if that isn't possible. */
function tryDefaultSql() {
  if (!process.env.DATABASE_URL) return null;
  try {
    // eslint-disable-next-line global-require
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

  if (!ceiling.configured) {
    return { allowed: true, spentMicros: 0, ceilingMicros: null, reason: 'not-configured' };
  }
  if (!ceiling.valid) {
    // Fail closed — an unparsable ceiling must not be read as "no ceiling".
    return { allowed: false, spentMicros: 0, ceilingMicros: null, reason: 'misconfigured' };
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
  misconfigured: { code: 'budget_misconfigured', message: 'not checked: daily AI budget is misconfigured' },
  'ledger-unavailable': { code: 'budget_ledger_unavailable', message: 'not checked: daily AI budget could not be read' },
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
  now = new Date(),
  isCustomerKey = false,
} = {}) {
  // Guard-level backstop: a BYOK call must never count against OUR ceiling,
  // regardless of what any call site does or forgets (Doctrine #4).
  if (isCustomerKey) return { recorded: false, reason: 'byok' };

  const dbSql = sql || tryDefaultSql();
  if (!dbSql) return { recorded: false, reason: 'ledger-unavailable' };

  const inTok = Number(inputTokens) > 0 ? Math.round(Number(inputTokens)) : 0;
  const outTok = Number(outputTokens) > 0 ? Math.round(Number(outputTokens)) : 0;
  const usdEstimated = usdFor(model, inTok, outTok);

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

// model_tier is documented as 'standard' | 'deep' (usage-ledger.js). A
// second-provider model is not the cheap engine model, so modelTierFor would
// call it 'deep'; label it by what its price implies instead: standard when it
// costs no more per output token than the cheap model, else deep.
function externalTierFor(model) {
  try {
    const { CHEAP_MODEL } = require('./engine-models');
    return priceFor(model).output <= priceFor(CHEAP_MODEL).output ? 'standard' : 'deep';
  } catch {
    return 'deep';
  }
}

// How many second-provider legs of one fix run are already booked, per ledger
// (the customer's own meter, the server account), so the normal path and the
// outer BUDGET_EXCEEDED catch of the same request never book a leg twice.
const externalBooked = new WeakMap();

/**
 * Book the second-provider legs (the Forensic consensus call to another model
 * provider, on OUR key) a run has spent, which the primary figures exclude
 * (budget-tracker.js recordExternal). Each leg is priced from the one price
 * table and goes to:
 *   - the customer's own usage row when `customerEvent` is given (suite
 *     `<tier>:<provider>`, `~est` when the tokens were estimated from
 *     characters, always keyOwner 'gatetest': the key is ours even when the
 *     primary provider ran on the customer's BYOK key), and
 *   - the server account, so the daily ceiling counts it, when `automatic`.
 * Never throws.
 *
 * @returns {Promise<{ booked: number }>} legs newly written to the server account
 */
async function bookExternalSpend({ sql, automatic, snap, run, customerEvent } = {}) {
  const legs = snap && Array.isArray(snap.external) ? snap.external : [];
  if (legs.length === 0) return { booked: 0 };
  const prior = (run && typeof run === 'object' && externalBooked.get(run)) || { customer: 0, server: 0 };
  const state = { ...prior };
  let booked = 0;
  for (let i = 0; i < legs.length; i += 1) {
    const leg = legs[i];
    if (customerEvent && i >= prior.customer) {
      try {
        const tierPart = String(customerEvent.suite || 'fix').slice(0, 20);
        await recordUsageIfConfigured({
          ...customerEvent,
          suite: `${tierPart}:${leg.provider}${leg.estimated ? '~est' : ''}`.slice(0, 40),
          modulesRun: 0, findingsTotal: 0, findingsBlocking: 0,
          aiCalls: 1,
          tokensIn: leg.inputTokens,
          tokensOut: leg.outputTokens,
          usdEstimated: leg.usd,
          keyOwner: 'gatetest',
          modelTier: externalTierFor(leg.model),
        }, { sql });
      } catch (err) {
        // error-ok: observability write; the leg already ran and was booked on the tracker.
        console.warn('[server-spend-guard] bookExternalSpend: customer ledger write failed (continuing):', err && err.message ? err.message : err);
      }
      state.customer = i + 1;
    }
    if (automatic === true && i >= prior.server && state.server === i) {
      const out = await recordServerSpend({
        sql,
        route: `/api/scan/fix:${leg.provider}`,
        model: leg.model,
        inputTokens: leg.inputTokens,
        outputTokens: leg.outputTokens,
        isCustomerKey: false,
      });
      if (out && out.recorded) { state.server = i + 1; booked += 1; }
    }
  }
  if (run && typeof run === 'object') externalBooked.set(run, state);
  return { booked };
}

module.exports = {
  bookExternalSpend,
  SERVER_ACCOUNT_KEY,
  AUTOMATIC_CALLER_HEADER,
  WATCH_AUTO_FIX_CALLER,
  isAutomaticFixCaller,
  bookFixSpend,
  withPaidRun,
  isPaidRun,
  checkServerSpend,
  recordServerSpend,
  describeNotChecked,
};
