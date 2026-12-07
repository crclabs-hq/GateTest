'use strict';
/**
 * Support agent AI budget — the ONE module that says whether the support
 * agent may call a model right now, and books what each call cost.
 *
 * Same shape as the medic's (lib/medic/budget.js: a daily USD cap of its own
 * from an env var, unset means DISABLED, a control that defaults OFF, spend
 * measured in the one ledger under a route prefix), with its own names — the
 * medic's code paths are not reused (Craig 2026-10-25 brief: "reuse its
 * shape, not its code path names").
 *
 * Configuration (names only; the values are Craig's — the proposed daily
 * ceiling is the ledger's decision-daily-ai-ceiling entry):
 *   GATETEST_SUPPORT_DAILY_AI_BUDGET_USD   the support agent's own daily cap
 *       on the platform key, USD. UNSET → no model call at all; the agent
 *       answers from fact-sheet retrieval only and hands the conversation to
 *       a person. Not a positive number → misconfigured, which also refuses.
 *   GATETEST_SUPPORT_MAX_MODEL_CALLS_PER_CONVERSATION  optional; default
 *       DEFAULT_MAX_CALLS_PER_CONVERSATION.
 *   GATETEST_SUPPORT_MAX_MODEL_CALLS_PER_IP_PER_DAY    optional; default
 *       DEFAULT_MAX_CALLS_PER_IP_PER_DAY.
 *
 * The gates, in order; the first refusal is the answer and its reason is
 * what /admin/support shows:
 *   1. the cap is configured and valid                       (no I/O)
 *   2. a platform API key exists                             (no I/O)
 *   3. the support control is 'on' — default OFF, read through the injected
 *      `isModelEnabled` (the control row lives in the support store, step 2);
 *      no reader means off
 *   4. the per-conversation and per-IP call counts are under their caps —
 *      read through the injected `counters`; no counters means the caps
 *      cannot be proven, which refuses (never an unmetered conversation)
 *   5. checkServerSpend — the platform-wide Meter 3 ceiling allows
 *   6. today's support spend PLUS this call's worst case fits under the cap.
 *      The worst case is priced from the request itself (prompt size,
 *      max_tokens, and a fallback attempt priced at the dearest known rate),
 *      so one call can never carry the day past the cap.
 *
 * Money is integer micro-dollars throughout; no float is compared to a cap.
 */

const { SERVER_ACCOUNT_KEY, checkServerSpend, recordServerSpend } = require('../server-spend-guard');
const { summarizeUsage, startOfUtcDay } = require('../usage-ledger');
const { priceFor, CHARS_PER_TOKEN, MODEL_PRICING } = require('../../../../src/core/budget-tracker');
const { loggedFailure } = require('../api-error');

// off-by-default: 2026-11-19 unset means the support agent makes no model call: AI spend on our key is Craig's (class d)
const SUPPORT_DAILY_AI_BUDGET_ENV = 'GATETEST_SUPPORT_DAILY_AI_BUDGET_USD';
const MAX_CALLS_PER_CONVERSATION_ENV = 'GATETEST_SUPPORT_MAX_MODEL_CALLS_PER_CONVERSATION';
const MAX_CALLS_PER_IP_ENV = 'GATETEST_SUPPORT_MAX_MODEL_CALLS_PER_IP_PER_DAY';
const MAX_ESCALATIONS_PER_CONVERSATION_ENV = 'GATETEST_SUPPORT_MAX_ESCALATIONS_PER_CONVERSATION';
const MAX_ESCALATIONS_PER_IP_ENV = 'GATETEST_SUPPORT_MAX_ESCALATIONS_PER_IP_PER_DAY';

/** Model calls one conversation may make (a turn makes one, or two when it escalates). */
const DEFAULT_MAX_CALLS_PER_CONVERSATION = 16;
/** Model calls one client IP may cause per UTC day, across all its conversations. */
const DEFAULT_MAX_CALLS_PER_IP_PER_DAY = 60;
/**
 * Escalation sub-caps (adversarial review of #6987): a client can force the
 * escalation tier on every turn (a low-confidence or truncated first tier),
 * and each escalation's worst case is ~300x a first-tier call. Without these,
 * ~13 escalated holds could take the model offline for the day for everyone.
 */
const DEFAULT_MAX_ESCALATIONS_PER_CONVERSATION = 3;
const DEFAULT_MAX_ESCALATIONS_PER_IP_PER_DAY = 10;

/**
 * support@ tickets per UTC day (adversarial review of #6989: the endpoint is
 * anonymous, and the mail transport also carries password resets and the
 * MCP key e-mail — a flood must not exhaust it).
 */
const MAX_TICKETS_PER_DAY_ENV = 'GATETEST_SUPPORT_MAX_TICKETS_PER_DAY';
const MAX_TICKETS_PER_IP_ENV = 'GATETEST_SUPPORT_MAX_TICKETS_PER_IP_PER_DAY';
const DEFAULT_MAX_TICKETS_PER_DAY = 100;
const DEFAULT_MAX_TICKETS_PER_IP_PER_DAY = 3;

/**
 * Hand-off reasons with their OWN daily ticket sub-cap, taken in the same
 * atomic statement as the shared caps (store.takeTicketSlot). A message in a
 * script the agent cannot read (unsupported_language) may be a greeting, and
 * one nothing understood (not_understood) may be anything, so neither may use
 * up the tickets that money requests need (the review of PR 7020, a8c5a4b8;
 * round 3 of PR 7291, which measured that the sub-caps alone did not do it).
 *
 * What is true, exactly: every ticket - a sub-capped reason's too - is counted
 * on the one shared `global` row, so a sub-cap by itself only bounds ITS reason
 * and leaves the rest of the shared cap to whoever comes first. Money
 * requests (every reason WITHOUT a sub-cap: a customer's request for a person,
 * a money action) therefore get a RESERVED share of the shared cap
 * (MONEY_TICKET_RESERVE_SHARE): a sub-capped reason is tested against the
 * shared row with the reserve taken off (supportTicketCaps `global`), so
 * however many such messages arrive, the reserve is left for money. The
 * shared per-client cap is not reserved: it bounds one client's own tickets.
 * One definition: reason -> env names and defaults.
 */
const MAX_UNSUPPORTED_TICKETS_PER_DAY_ENV = 'GATETEST_SUPPORT_MAX_UNSUPPORTED_TICKETS_PER_DAY';
const MAX_UNSUPPORTED_TICKETS_PER_IP_ENV = 'GATETEST_SUPPORT_MAX_UNSUPPORTED_TICKETS_PER_IP_PER_DAY';
// A message the agent did not positively understand (default-deny.js) files a
// ticket too, under its own sub-cap and outside the money reserve.
const MAX_NOT_UNDERSTOOD_TICKETS_PER_DAY_ENV = 'GATETEST_SUPPORT_MAX_NOT_UNDERSTOOD_TICKETS_PER_DAY';
const MAX_NOT_UNDERSTOOD_TICKETS_PER_IP_ENV = 'GATETEST_SUPPORT_MAX_NOT_UNDERSTOOD_TICKETS_PER_IP_PER_DAY';
/** The share of the shared daily ticket cap only money requests (reasons with no sub-cap) may take. */
const MONEY_TICKET_RESERVE_SHARE = 0.5;
const TICKET_SUB_CAPS = Object.freeze({
  not_understood: Object.freeze({ globalEnv: MAX_NOT_UNDERSTOOD_TICKETS_PER_DAY_ENV, perIpEnv: MAX_NOT_UNDERSTOOD_TICKETS_PER_IP_ENV, global: 40, perIp: 2 }),
  unsupported_language: Object.freeze({ globalEnv: MAX_UNSUPPORTED_TICKETS_PER_DAY_ENV, perIpEnv: MAX_UNSUPPORTED_TICKETS_PER_IP_ENV, global: 20, perIp: 1 }),
});

/**
 * The not_understood details that may be a person's money case (default-deny.js nonTemplateDenial, plus a short message):
 * the commerce was asked about outside an answer-template, a money word, an unread amount or symbol, "I never ...", the
 * customer's own purchase or plan. They file under the MONEY reserve, never under the not_understood sub-cap: a flood of
 * messages the agent merely did not read must not use up the tickets for these (round 4 of PR 7291: after 100
 * not_understood messages, a personal-matter, complaint-shape, unread-symbols, commerce or one-word money message was
 * dropped to "e-mail us" because it shared the sub-cap). Details not listed here (no-confident-match, unread-words,
 * unread-shape - a bare number or a pictograph that is not money, round 6 of PR 7291 - and the model's own) are the sub-cap's.
 */
const MONEY_ELIGIBLE_DETAILS = Object.freeze(['money-question', 'commerce-not-template', 'money-facts-only', 'personal-matter', 'complaint-shape', 'unread-symbols']);

/**
 * The reason whose caps a hand-off's ticket is tested against: the hand-off's own, except that a not_understood
 * hand-off that may be a money case files as money_action (the money reserve). `short`: the message is one or two words
 * ("paise", "cashback", "£") - it may be a money request in a word the agent does not read, so it is money-eligible too.
 *
 * @param {{ reason: string, detail?: string }|null} handoff
 * @param {{ short?: boolean }} [opts]
 */
function ticketCapReason(handoff, { short = false } = {}) {
  if (!handoff || typeof handoff.reason !== 'string') return null;
  if (handoff.reason !== 'not_understood') return handoff.reason;
  return short || MONEY_ELIGIBLE_DETAILS.includes(handoff.detail) ? 'money_action' : 'not_understood';
}

/**
 * The ticket caps for a hand-off reason; a nonsense value counts as 0 (no
 * automatic tickets). `sub` is that reason's own sub-cap, or null. `global` is
 * the shared daily cap this reason is tested against: the whole of it for a
 * money request, the cap less the money reserve for a sub-capped reason.
 */
function supportTicketCaps(env, reason = null) {
  const g = positiveIntEnv(env, MAX_TICKETS_PER_DAY_ENV, DEFAULT_MAX_TICKETS_PER_DAY);
  const ip = positiveIntEnv(env, MAX_TICKETS_PER_IP_ENV, DEFAULT_MAX_TICKETS_PER_IP_PER_DAY);
  const def = reason && Object.prototype.hasOwnProperty.call(TICKET_SUB_CAPS, reason) ? TICKET_SUB_CAPS[reason] : null;
  let sub = null;
  const shared = g.ok ? g.value : 0;
  // A sub-capped reason may fill the shared row only up to the cap less the money reserve; money requests up to the cap.
  let global = shared;
  if (def) {
    const sg = positiveIntEnv(env, def.globalEnv, def.global);
    const sip = positiveIntEnv(env, def.perIpEnv, def.perIp);
    sub = { scope: reason, global: sg.ok ? sg.value : 0, perIp: sip.ok ? sip.value : 0 };
    global = shared - Math.ceil(shared * MONEY_TICKET_RESERVE_SHARE);
  }
  return { global, perIp: ip.ok ? ip.value : 0, sub };
}

/** Every support model call books its spend under a route starting with this. */
const SUPPORT_ROUTE_PREFIX = 'support:';
const ROUTE_ANSWER = `${SUPPORT_ROUTE_PREFIX}answer`;
const ROUTE_ESCALATE = `${SUPPORT_ROUTE_PREFIX}escalate`;

/** Reasons — one definition, pinned by tests, shown on /admin/support. */
const REASON_NOT_CONFIGURED = 'support AI budget not configured';
const REASON_MISCONFIGURED = 'support AI budget misconfigured';
const REASON_NO_API_KEY = 'no platform API key';
const REASON_CONTROL_OFF = 'support model off';
const REASON_COUNTERS_UNAVAILABLE = 'support call counters unavailable';
const REASON_CAPS_MISCONFIGURED = 'support call caps misconfigured';
const REASON_CONVERSATION_CAP = 'conversation cap';
const REASON_IP_CAP = 'per-IP daily cap';
const REASON_ESCALATION_CAP = 'conversation escalation cap';
const REASON_ESCALATION_IP_CAP = 'per-IP daily escalation cap';
const REASON_DAILY_CAP = 'support daily cap';
const REASON_LEDGER_UNAVAILABLE = 'support ledger unavailable';
const REASON_PLATFORM_PREFIX = 'platform ceiling: ';

/**
 * What a refusal means to a customer — the UI's honest state (step 3):
 *   off          the agent runs without a model by configuration
 *   capped       a limit was reached; it lifts by itself
 *   unavailable  something the gate needs could not be read
 */
function modelStateFor(reason) {
  if ([REASON_NOT_CONFIGURED, REASON_MISCONFIGURED, REASON_NO_API_KEY, REASON_CONTROL_OFF, REASON_CAPS_MISCONFIGURED].includes(reason)) return 'off';
  if ([REASON_CONVERSATION_CAP, REASON_IP_CAP, REASON_DAILY_CAP, REASON_ESCALATION_CAP, REASON_ESCALATION_IP_CAP].includes(reason) || String(reason).startsWith(REASON_PLATFORM_PREFIX)) return 'capped';
  return 'unavailable';
}

function envString(env, name) {
  return env && typeof env[name] === 'string' ? env[name].trim() : '';
}

/** The daily cap in micro-dollars. Unset is "not configured", never zero. */
function supportDailyCap(env) {
  const raw = envString(env, SUPPORT_DAILY_AI_BUDGET_ENV);
  if (!raw) return { configured: false, valid: false, micros: null };
  const n = Number(raw);
  const rounded = Math.round(n * 1e6);
  if (!Number.isFinite(n) || n <= 0 || !Number.isFinite(rounded) || rounded <= 0 || !Number.isSafeInteger(rounded) || n > 1e6) {
    return { configured: true, valid: false, micros: null };
  }
  return { configured: true, valid: true, micros: rounded };
}

function positiveIntEnv(env, name, fallback) {
  const raw = envString(env, name);
  if (!raw) return { ok: true, value: fallback, source: 'default' };
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return { ok: false, raw };
  return { ok: true, value: n, source: 'env' };
}

/** Both call caps, or `{ ok: false }` when either env is set to nonsense. */
function supportCallCaps(env) {
  const conversation = positiveIntEnv(env, MAX_CALLS_PER_CONVERSATION_ENV, DEFAULT_MAX_CALLS_PER_CONVERSATION);
  const ip = positiveIntEnv(env, MAX_CALLS_PER_IP_ENV, DEFAULT_MAX_CALLS_PER_IP_PER_DAY);
  const escConversation = positiveIntEnv(env, MAX_ESCALATIONS_PER_CONVERSATION_ENV, DEFAULT_MAX_ESCALATIONS_PER_CONVERSATION);
  const escIp = positiveIntEnv(env, MAX_ESCALATIONS_PER_IP_ENV, DEFAULT_MAX_ESCALATIONS_PER_IP_PER_DAY);
  if (!conversation.ok || !ip.ok || !escConversation.ok || !escIp.ok) return { ok: false };
  return {
    ok: true,
    perConversation: conversation.value,
    perIpPerDay: ip.value,
    escalationsPerConversation: escConversation.value,
    escalationsPerIpPerDay: escIp.value,
  };
}

/** The dearest rate in the price table — what an unnamed fallback attempt is priced at. */
const DEAREST_RATE = Object.values(MODEL_PRICING).reduce(
  (worst, r) => (r.output > worst.output ? r : worst),
  { input: 0, output: 0 },
);

/** Micro-dollars for `tokens` at `usdPerMTok` — USD per million tokens is micro-dollars per token. */
function micros(tokens, usdPerMTok) {
  return Math.ceil(Math.max(0, Number(tokens) || 0) * usdPerMTok);
}

/**
 * The most a request can cost: its prompt (over-counted at CHARS_PER_TOKEN,
 * which errs high), every output token it allows, and — when it asks for a
 * server-side fallback — one more attempt at the dearest known rate.
 *
 * @param {{ model: string, promptChars: number, maxTokens: number, withFallback?: boolean }} req
 */
function worstCaseMicros({ model, promptChars, maxTokens, withFallback = false }) {
  const inTok = Math.ceil((Number(promptChars) || 0) / CHARS_PER_TOKEN);
  // A cache write bills at 1.25x input; assume every prompt token is one.
  const writeIn = Math.ceil(inTok * 1.25);
  const rate = priceFor(model);
  let total = micros(writeIn, rate.input) + micros(maxTokens, rate.output);
  if (withFallback) total += micros(writeIn, DEAREST_RATE.input) + micros(maxTokens, DEAREST_RATE.output);
  return total;
}

/** Today's support spend (UTC day) in micro-dollars, from the one ledger. */
async function supportSpentTodayMicros(sql, now) {
  const summary = await summarizeUsage(sql, SERVER_ACCOUNT_KEY, {
    from: startOfUtcDay(now),
    to: now,
    suitePrefix: SUPPORT_ROUTE_PREFIX,
  });
  return Math.round((Number(summary.totals.usdEstimated) || 0) * 1e6);
}

/**
 * May the support agent make this model call?
 *
 * @param {{
 *   env: object, sql?: Function, now: Date, apiKey?: string,
 *   isModelEnabled?: () => Promise<boolean>,
 *   counters?: { read: (k: { conversationId: string, ipKey: string, now: Date }) => Promise<{ conversationCalls: number, ipCallsToday: number }> },
 *   spendGuard?: { checkServerSpend: Function },
 * }} deps
 * @param {{ conversationId: string, ipKey: string, worstCaseMicros: number, tier?: 'answer'|'escalate' }} call
 * @returns {Promise<{ allowed: true, spentMicros: number, capMicros: number, caps: object } | { allowed: false, reason: string, state: string, detail?: object }>}
 */
async function supportModelGate(deps, call) {
  // The read here is the cheap early answer. The binding check is the
  // counters' atomic reserve() (support store), which re-tests every cap in
  // the same statement that takes the slot — two requests that both pass
  // this read cannot both take the last slot.
  const refuse = (reason, detail) => ({ allowed: false, reason, state: modelStateFor(reason), ...(detail ? { detail } : {}) });
  const cap = supportDailyCap(deps.env);
  if (!cap.configured) return refuse(REASON_NOT_CONFIGURED);
  if (!cap.valid) return refuse(REASON_MISCONFIGURED);
  if (!deps.apiKey) return refuse(REASON_NO_API_KEY);
  const caps = supportCallCaps(deps.env);
  if (!caps.ok) return refuse(REASON_CAPS_MISCONFIGURED);

  let on = false;
  try {
    on = typeof deps.isModelEnabled === 'function' ? (await deps.isModelEnabled()) === true : false;
  } catch {
    on = false; // error-ok — an unreadable control is an OFF control, never an armed one
  }
  if (!on) return refuse(REASON_CONTROL_OFF);

  if (!deps.counters || typeof deps.counters.read !== 'function') return refuse(REASON_COUNTERS_UNAVAILABLE);
  let counts;
  try {
    counts = await deps.counters.read({ conversationId: call.conversationId, ipKey: call.ipKey, now: deps.now });
  } catch (err) {
    return refuse(REASON_COUNTERS_UNAVAILABLE, { error: loggedFailure('support-budget', err, 'the counters could not be read') });
  }
  if (!counts || !Number.isInteger(counts.conversationCalls) || !Number.isInteger(counts.ipCallsToday)) {
    return refuse(REASON_COUNTERS_UNAVAILABLE);
  }
  if (counts.conversationCalls >= caps.perConversation) return refuse(REASON_CONVERSATION_CAP, { calls: counts.conversationCalls, cap: caps.perConversation });
  if (counts.ipCallsToday >= caps.perIpPerDay) return refuse(REASON_IP_CAP, { calls: counts.ipCallsToday, cap: caps.perIpPerDay });
  if (call.tier === 'escalate') {
    if (!Number.isInteger(counts.conversationEscalations) || !Number.isInteger(counts.ipEscalationsToday)) return refuse(REASON_COUNTERS_UNAVAILABLE);
    if (counts.conversationEscalations >= caps.escalationsPerConversation) return refuse(REASON_ESCALATION_CAP, { escalations: counts.conversationEscalations, cap: caps.escalationsPerConversation });
    if (counts.ipEscalationsToday >= caps.escalationsPerIpPerDay) return refuse(REASON_ESCALATION_IP_CAP, { escalations: counts.ipEscalationsToday, cap: caps.escalationsPerIpPerDay });
  }

  const guard = deps.spendGuard && typeof deps.spendGuard.checkServerSpend === 'function' ? deps.spendGuard.checkServerSpend : checkServerSpend;
  const platform = await guard({ sql: deps.sql, now: deps.now });
  if (!platform.allowed) return refuse(`${REASON_PLATFORM_PREFIX}${platform.reason}`);

  if (!deps.sql) return refuse(REASON_LEDGER_UNAVAILABLE);
  let spentMicros;
  try {
    spentMicros = await supportSpentTodayMicros(deps.sql, deps.now);
  } catch (err) {
    // Cannot prove we are under the cap — fail closed, never spend blind.
    return refuse(REASON_LEDGER_UNAVAILABLE, { error: loggedFailure('support-budget', err, 'the ledger could not be read') });
  }
  const worst = Math.max(0, Math.ceil(Number(call.worstCaseMicros) || 0));
  if (spentMicros + worst > cap.micros) return refuse(REASON_DAILY_CAP, { spentMicros, worstCaseMicros: worst, capMicros: cap.micros });
  return { allowed: true, spentMicros, capMicros: cap.micros, caps };
}

/**
 * The per-attempt token counts of one response: `usage.iterations` when the
 * server ran a fallback (it is the per-attempt source of truth; top-level
 * usage covers only the attempt that answered), else the top-level usage.
 * Cache tokens become input-equivalent tokens at their billed weight —
 * writes 1.25x, reads 0.1x (the highest read rate any priced model has) —
 * so the ledger's one price table prices them without a second table.
 *
 * @returns {Array<{ model: string, inputTokens: number, outputTokens: number }>}
 */
function attemptsFromResponse(response, requestedModel) {
  const usage = response && response.usage ? response.usage : null;
  const servedModel = (response && typeof response.model === 'string' && response.model) || requestedModel;
  const one = (u, model) => ({
    model,
    inputTokens: (Number(u.input_tokens) || 0)
      + Math.ceil((Number(u.cache_creation_input_tokens) || 0) * 1.25)
      + Math.ceil((Number(u.cache_read_input_tokens) || 0) * 0.1),
    outputTokens: Number(u.output_tokens) || 0,
  });
  if (!usage) return [];
  if (Array.isArray(usage.iterations) && usage.iterations.length > 0) {
    return usage.iterations.map((it) => one(it, (typeof it.model === 'string' && it.model) || servedModel));
  }
  return [one(usage, servedModel)];
}

/**
 * Book one support model call in the ledger — one row per attempt, each at
 * the rate of the model that ran it. Never throws (recordServerSpend's
 * contract); returns what it booked so the caller can show it.
 */
async function recordSupportSpend({ sql, route, response, requestedModel, now }) {
  const attempts = attemptsFromResponse(response, requestedModel);
  const booked = [];
  for (const a of attempts) {
    const r = await recordServerSpend({ sql, route, model: a.model, inputTokens: a.inputTokens, outputTokens: a.outputTokens, now });
    booked.push({ ...a, recorded: r.recorded, usdMicros: Math.round((Number(r.usdEstimated) || 0) * 1e6) });
  }
  return booked;
}

module.exports = {
  SUPPORT_DAILY_AI_BUDGET_ENV,
  MAX_CALLS_PER_CONVERSATION_ENV,
  MAX_CALLS_PER_IP_ENV,
  MAX_ESCALATIONS_PER_CONVERSATION_ENV,
  MAX_ESCALATIONS_PER_IP_ENV,
  DEFAULT_MAX_ESCALATIONS_PER_CONVERSATION,
  DEFAULT_MAX_ESCALATIONS_PER_IP_PER_DAY,
  REASON_ESCALATION_CAP,
  REASON_ESCALATION_IP_CAP,
  MAX_TICKETS_PER_DAY_ENV,
  MAX_TICKETS_PER_IP_ENV,
  DEFAULT_MAX_TICKETS_PER_DAY,
  DEFAULT_MAX_TICKETS_PER_IP_PER_DAY,
  supportTicketCaps,
  ticketCapReason,
  MONEY_ELIGIBLE_DETAILS,
  TICKET_SUB_CAPS,
  MONEY_TICKET_RESERVE_SHARE,
  MAX_UNSUPPORTED_TICKETS_PER_DAY_ENV,
  MAX_NOT_UNDERSTOOD_TICKETS_PER_DAY_ENV,
  MAX_NOT_UNDERSTOOD_TICKETS_PER_IP_ENV,
  MAX_UNSUPPORTED_TICKETS_PER_IP_ENV,
  DEFAULT_MAX_CALLS_PER_CONVERSATION,
  DEFAULT_MAX_CALLS_PER_IP_PER_DAY,
  SUPPORT_ROUTE_PREFIX,
  ROUTE_ANSWER,
  ROUTE_ESCALATE,
  REASON_NOT_CONFIGURED,
  REASON_MISCONFIGURED,
  REASON_NO_API_KEY,
  REASON_CONTROL_OFF,
  REASON_COUNTERS_UNAVAILABLE,
  REASON_CAPS_MISCONFIGURED,
  REASON_CONVERSATION_CAP,
  REASON_IP_CAP,
  REASON_DAILY_CAP,
  REASON_LEDGER_UNAVAILABLE,
  REASON_PLATFORM_PREFIX,
  modelStateFor,
  supportDailyCap,
  positiveIntEnv,
  supportCallCaps,
  worstCaseMicros,
  supportSpentTodayMicros,
  supportModelGate,
  attemptsFromResponse,
  recordSupportSpend,
};
