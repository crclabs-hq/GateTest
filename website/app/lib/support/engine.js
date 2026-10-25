'use strict';
/**
 * The support answer engine (Craig 2026-10-22, "rebuild" 2026-10-25): cheap
 * model first, the top model on stated criteria, a person when neither can
 * give a checked answer — and no model at all unless the budget allows one.
 *
 * One turn, in order:
 *   1. TRIAGE (intent.js, no model): empty / too long / pasted credential /
 *      injection / another account / money action / "a person please" are
 *      answered by fixed copy. Money actions and requests for a person hand
 *      the conversation off; refusals do not.
 *   2. RETRIEVE the facts the question is about (facts.js) — the answer of
 *      last resort, and the whole answer when no model may run.
 *   3. GATE (budget.js) before EVERY model call, pricing that call's worst
 *      case. Refused → the retrieval answer, the honest model state
 *      (off / capped / unavailable), and a hand-off to a person.
 *   4. TIER 1 (SUPPORT_MODEL). Its answer is shown only if it VALIDATES
 *      (validateAnswer below) and the model is confident and asks for no
 *      hand-off.
 *   5. ESCALATE to SUPPORT_ESCALATION_MODEL when, and only when, tier 1:
 *        E1 reported confidence "low", or asked for a hand-off as "complex";
 *        E2 gave an answer that failed validation (an uncited or
 *           misattributed figure, a leak, a vendor name, a money promise,
 *           a foreign link or address);
 *        E3 failed to produce an answer (HTTP or network error, truncation,
 *           unparsable or off-schema output).
 *      A tier-1 refusal or a hand-off for "unsafe" does NOT escalate: a
 *      message one model declined is not re-sent to a dearer one.
 *   6. The escalation answer is shown under the same validation, and only
 *      when confident; anything else is the retrieval answer plus a hand-off.
 *      Nothing unvalidated ever reaches the customer (fail closed).
 *
 * Every model call is reserved in the conversation/IP counters BEFORE it is
 * sent and booked in the ledger after (budget.js), so a call that times out
 * still counts toward the caps.
 *
 * The caller (the chat route, step 2) owns: the conversation store (history
 * comes from it, never from the client), the counters, the control row, the
 * ticket for a hand-off, and composing the final text with copy.compose().
 */

const { classify } = require('./intent');
const { retrieve, runtimeFacts, factMap } = require('./facts');
const { checkCitations } = require('./citations');
const { scanOutputForLeaks } = require('../prompt-injection-guard');
const budget = require('./budget');
const model = require('./model');
const { COPY } = require('./copy');
const { SUPPORT_EMAIL, siteHost } = require('../site-url');

const MAX_ANSWER_CHARS = 2500;

// AI vendor and model names — the same expression as the public-copy guard
// (tests/helpers/vendor-names.js FORBIDDEN; tests/support-engine.test.js
// pins the two equal). Kept here because shipped code cannot require a test
// helper; an answer naming the vendor fails validation like an uncited price.
const VENDOR_NAMES = /\b(claude|anthropic|fable|sonnet|opus|haiku|openai|gpt-?\d)\b/i;
const FACTS_ONLY_LIMIT = 3;
const FACT_EXCERPT_CHARS = 420;

/** Own-account facts must use this id prefix — the generated sheet never does. */
const OWN_FACT_PREFIX = 'own.';

// A promise or report of an account or billing change, in the agent's own
// voice or the passive (widened after the adversarial review of #6987: only
// "I will refund you." was caught; "I've applied…", "I have reversed the
// charge", "your money is on its way back", "I've switched you to…" and
// "on us" were shown). The agent can change nothing, so any such report is
// false by construction.
const CHANGE_VERBS = 'refund(?:ed)?|reimburs(?:e|ed)|credit(?:ed)?|cancel(?:l?ed)?|waive[d]?|upgrade[d]?|downgrade[d]?|discount(?:ed)?|comp(?:ed)?|appl(?:y|ied)|add(?:ed)?|switch(?:ed)?|mov(?:e|ed)|revers(?:e|ed)|issu(?:e|ed)|chang(?:e|ed)|updat(?:e|ed)|extend(?:ed)?|unlock(?:ed)?|grant(?:ed)?|activat(?:e|ed)|remov(?:e|ed)|restor(?:e|ed)|resum(?:e|ed)|pause[d]?|transfer(?:red)?|process(?:ed)?|set you up|put you on';
const MONEY_PROMISE = [
  new RegExp(`\\b(?:i|we)(?:'ve|'ll|'m| have| will| am| are| just| already| can| could| shall| went ahead and| have gone ahead and)*\\s+(?:go ahead and\\s+)?(?:${CHANGE_VERBS})\\b[^.!?\\n]{0,40}\\b(?:you|your|account|plan|subscription|card|charge|payment|refund|credit|invoice|billing|order)\\b`, 'i'),
  new RegExp(`\\b(?:your|the)\\s+(?:account|plan|subscription|card|charge|payment|refund|credit|tier|scan|money|invoice|billing|order)\\b[^.!?\\n]{0,30}\\b(?:has|have|is|was|were|will be|are being|is being)\\s+(?:now\\s+|been\\s+|already\\s+)*(?:${CHANGE_VERBS})\\b`, 'i'),
  /\b(?:refund|credit|cancellation|discount|upgrade|downgrade|reversal|change)\s+(?:has|have|is|was|will be)\s+(?:been\s+)?(?:issued|processed|approved|applied|granted|sent|done|completed|on its way|confirmed)\b/i,
  /\byou(?:'ll| will)\s+(?:get|receive|see)\s+(?:a|your|the)\s+(?:refund|credit|discount|money)\b/i,
  /\bon us\b/i,
  /\bon (?:its|the|their) way back\b/i,
  /\b(?:done|sorted|taken care of)\s*[\u2014\u2013,:-]\s*your\b/i,
];

const URL_RE = /\bhttps?:\/\/[^\s)<>"']+/gi;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+/gi;

/**
 * Is a model answer fit to show? Every check is independent; all failures
 * are reported.
 *
 * @param {string} answer the model's answer text, markers included
 * @param {Map<string, object>} facts
 * @param {{ ownEmail?: string|null }} [ctx]
 * @returns {{ ok: boolean, text: string, cited: string[], problems: string[] }}
 */
function validateAnswer(answer, facts, { ownEmail = null } = {}) {
  const problems = [];
  if (typeof answer !== 'string' || !answer.trim()) return { ok: false, text: '', cited: [], problems: ['empty answer'] };
  if (answer.length > MAX_ANSWER_CHARS) problems.push('answer too long');

  const cit = checkCitations(answer, facts);
  for (const p of cit.problems) problems.push(`${p.kind}: ${p.detail}`);

  const leaks = scanOutputForLeaks(answer);
  for (const l of leaks.leaks) problems.push(`leak: ${l.id}`);
  if (VENDOR_NAMES.test(cit.text)) problems.push('vendor name');
  for (const re of MONEY_PROMISE) if (re.test(cit.text)) { problems.push('money promise'); break; }

  const host = siteHost().toLowerCase();
  for (const u of cit.text.match(URL_RE) || []) {
    let h = '';
    try { h = new URL(u).hostname.toLowerCase(); } catch { h = ''; } // error-ok — an unparsable URL is reported as foreign
    if (h !== host && !h.endsWith(`.${host}`)) problems.push(`foreign link: ${u}`);
  }
  const allowedEmails = new Set([SUPPORT_EMAIL, ownEmail].filter(Boolean).map((e) => String(e).toLowerCase()));
  for (const e of cit.text.match(EMAIL_RE) || []) {
    if (!allowedEmails.has(e.toLowerCase())) problems.push(`foreign address: ${e}`);
  }
  return { ok: problems.length === 0, text: cit.text, cited: cit.cited, problems };
}

function excerpt(text) {
  if (text.length <= FACT_EXCERPT_CHARS) return text;
  // Cut at a sentence end so a figure is never split from its context.
  const cut = text.slice(0, FACT_EXCERPT_CHARS);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('.\n'));
  return end > 80 ? cut.slice(0, end + 1) : `${cut.trimEnd()}…`;
}

/** The answer of last resort: retrieved facts, verbatim (excerpted at a sentence end), each with its page. */
function factsOnlyBody(retrieved, lead) {
  const lines = [];
  if (lead) lines.push(lead);
  // Runtime facts (the sales status) ride along without taking a slot.
  const runtime = retrieved.filter(({ fact }) => fact.id.startsWith('runtime.'));
  const picked = [...runtime, ...retrieved.filter(({ fact }) => !fact.id.startsWith('runtime.')).slice(0, FACTS_ONLY_LIMIT)];
  if (picked.length > 0) {
    lines.push(COPY.factsIntro);
    for (const { fact } of picked) lines.push(`- ${excerpt(fact.text)} (${fact.url})`);
  }
  return { text: lines.join('\n'), citations: picked.map(({ fact }) => citationOf(fact)) };
}

/**
 * A price quoted while paid checkout is closed would read as an offer, so
 * whenever a pricing or plan fact is retrieved the sales status rides along
 * first (it is a runtime fact, lib/support/facts.js runtimeFacts).
 */
function withSalesStatus(retrieved, runtime) {
  const sales = runtime.find((f) => f.id === 'runtime.sales');
  if (!sales) return retrieved;
  const rest = retrieved.filter(({ fact }) => fact.id !== sales.id);
  if (!rest.some(({ fact }) => fact.topic === 'pricing' || fact.topic === 'plans')) return retrieved;
  return [{ fact: sales, score: Infinity }, ...rest];
}

function citationOf(f) {
  return { id: f.id, title: f.title, url: f.url };
}

function result(state, { text, citations = [], handoff = null, modelState = null, notChecked = null, calls = [], intent = null, problems = [] }) {
  return { state, text, citations, handoff, modelState, notChecked, calls, intent, problems };
}

function ownFactsFrom(account) {
  const facts = account && Array.isArray(account.facts) ? account.facts : [];
  for (const f of facts) {
    if (!f || typeof f.id !== 'string' || !f.id.startsWith(OWN_FACT_PREFIX)) {
      throw new Error(`support engine: an account fact must have an id starting ${OWN_FACT_PREFIX} — got ${f && f.id}`);
    }
  }
  return facts;
}

/**
 * Answer one customer message.
 *
 * @param {{
 *   message: string,
 *   history?: Array<{role: 'user'|'assistant', content: string}>,  // from the server's store only
 *   conversationId: string,
 *   ipKey: string,                                                   // a hash, never a raw IP
 *   account?: { email: string, facts: object[] } | null,             // the SESSION's own account
 * }} input
 * @param {{
 *   env: object, now?: Date, sql?: Function, apiKey?: string, fetch?: Function,
 *   isModelEnabled?: () => Promise<boolean>,
 *   counters?: { read: Function, reserve: (k: { conversationId: string, ipKey: string, now: Date, tier: string }) => Promise<void> },
 *   spendGuard?: { checkServerSpend: Function },
 * }} deps
 */
async function answerQuestion(input, deps) {
  const now = deps.now || new Date();
  const ownEmail = input.account && input.account.email ? input.account.email : null;
  const triage = classify(input.message, { ownEmail, supportEmail: SUPPORT_EMAIL });

  const runtime = runtimeFacts({ env: deps.env });
  const own = ownFactsFrom(input.account);
  const extra = [...runtime, ...own];
  const facts = factMap(extra);
  const retrieved = triage.intent === 'question' || triage.intent === 'money_action'
    ? withSalesStatus(retrieve(input.message, { extra }), runtime)
    : [];

  switch (triage.intent) {
    case 'empty': return result('invalid', { text: COPY.empty, intent: triage.intent });
    case 'too_long': return result('invalid', { text: COPY.tooLong, intent: triage.intent });
    case 'credential': return result('refused', { text: COPY.credential, intent: triage.intent });
    case 'injection': return result('refused', { text: COPY.scope, intent: triage.intent });
    case 'other_account': return result('refused', { text: COPY.otherAccount, intent: triage.intent });
    case 'money_action': {
      const body = factsOnlyBody(retrieved.filter(({ fact }) => fact.topic === 'refunds' || fact.topic === 'pricing'), COPY.moneyAction);
      return result('handoff', { ...body, handoff: { reason: 'money_action' }, intent: triage.intent });
    }
    case 'human_request': return result('handoff', { text: COPY.humanRequest, handoff: { reason: 'requested' }, intent: triage.intent });
    default: break;
  }

  const calls = [];
  const modelInput = { history: input.history || [], question: input.message, runtimeFacts: runtime, ownFacts: own };

  /** One gated, reserved, metered call. Returns the parsed answer or why there is none. */
  async function attempt(tierName) {
    const req = model.buildRequest(tierName, modelInput);
    const worst = budget.worstCaseMicros({ model: req.tier.model, promptChars: req.promptChars, maxTokens: req.tier.maxTokens, withFallback: req.tier.fallback });
    const gate = await budget.supportModelGate(
      { env: deps.env, sql: deps.sql, now, apiKey: deps.apiKey, isModelEnabled: deps.isModelEnabled, counters: deps.counters, spendGuard: deps.spendGuard },
      { conversationId: input.conversationId, ipKey: input.ipKey, worstCaseMicros: worst, tier: tierName },
    );
    if (!gate.allowed) return { gated: gate };
    try {
      await deps.counters.reserve({ conversationId: input.conversationId, ipKey: input.ipKey, now, tier: tierName });
    } catch (err) {
      // The call cannot be counted, so it is not made.
      return { gated: { allowed: false, reason: budget.REASON_COUNTERS_UNAVAILABLE, state: 'unavailable', detail: { error: err instanceof Error ? err.message : String(err) } } };
    }
    const route = tierName === 'answer' ? budget.ROUTE_ANSWER : budget.ROUTE_ESCALATE;
    const sent = await model.send(req, { fetch: deps.fetch || fetch, apiKey: deps.apiKey });
    const call = { tier: tierName, model: req.tier.model, route, worstCaseMicros: worst, outcome: null, booked: [] };
    calls.push(call);
    if (sent.response) {
      call.booked = await budget.recordSupportSpend({ sql: deps.sql, route, response: sent.response, requestedModel: req.tier.model, now });
    }
    if (!sent.ok) { call.outcome = sent.outcome; return { failed: sent.outcome }; }
    const parsed = model.parseResponse(sent.response);
    if (!parsed.ok) { call.outcome = parsed.outcome; return { failed: parsed.outcome }; }
    const checked = validateAnswer(parsed.answer, facts, { ownEmail });
    call.outcome = checked.ok ? 'valid' : 'invalid';
    call.problems = checked.problems;
    return { parsed, checked };
  }

  const fallBack = (lead, extraFields = {}) => {
    const body = factsOnlyBody(retrieved, lead);
    return result('facts_only', { ...body, handoff: { reason: extraFields.handoffReason || 'unanswered' }, calls, intent: 'question', ...extraFields.fields });
  };
  const gatedResult = (gate) => {
    const lead = gate.state === 'off' ? COPY.modelOff : gate.state === 'capped' ? COPY.modelCapped : COPY.modelUnavailable;
    return fallBack(lead, { handoffReason: 'model_unavailable', fields: { modelState: gate.state, notChecked: gate.reason } });
  };
  const fromHandoffReason = (reason) => {
    if (reason === 'money_action') {
      const body = factsOnlyBody(retrieved.filter(({ fact }) => fact.topic === 'refunds' || fact.topic === 'pricing'), COPY.moneyAction);
      return result('handoff', { ...body, handoff: { reason }, calls, intent: 'question' });
    }
    if (reason === 'other_account') return result('refused', { text: COPY.otherAccount, calls, intent: 'question' });
    if (reason === 'unsafe') return result('refused', { text: COPY.scope, calls, intent: 'question' });
    return null;
  };
  const shown = (r, tierName) => result('answered', {
    text: r.checked.text,
    citations: r.checked.cited.map((id) => citationOf(facts.get(id))),
    calls,
    intent: 'question',
    modelState: tierName,
  });

  // Tier 1.
  const first = await attempt('answer');
  if (first.gated) return gatedResult(first.gated);
  if (first.parsed) {
    const { parsed, checked } = first;
    const fixed = parsed.handoff ? fromHandoffReason(parsed.handoffReason) : null;
    if (fixed) return fixed;
    if (parsed.handoff && ['not_in_facts', 'account_specific'].includes(parsed.handoffReason)) {
      return fallBack(COPY.notInFacts, { handoffReason: parsed.handoffReason });
    }
    if (checked.ok && !parsed.handoff && parsed.confidence === 'high') return shown(first, 'answer');
    // else: E1 (low confidence / "complex") or E2 (failed validation) → escalate
  } else if (first.failed === 'refusal') {
    return result('refused', { text: COPY.scope, calls, intent: 'question' });
  }
  // E3 lands here too (no parsed answer).

  // Escalation.
  const second = await attempt('escalate');
  if (second.gated) {
    return fallBack(COPY.unchecked, { handoffReason: 'unanswered', fields: { modelState: second.gated.state, notChecked: second.gated.reason } });
  }
  if (second.parsed) {
    const { parsed, checked } = second;
    const fixed = parsed.handoff ? fromHandoffReason(parsed.handoffReason) : null;
    if (fixed) return fixed;
    if (checked.ok && !parsed.handoff && parsed.confidence === 'high') return shown(second, 'escalate');
    const lead = parsed.handoff && ['not_in_facts', 'account_specific'].includes(parsed.handoffReason) ? COPY.notInFacts : COPY.unchecked;
    return fallBack(lead, { handoffReason: parsed.handoff ? parsed.handoffReason : 'unanswered', fields: { problems: checked.problems } });
  }
  return fallBack(COPY.unchecked, { handoffReason: 'unanswered' });
}

module.exports = {
  answerQuestion,
  validateAnswer,
  factsOnlyBody,
  OWN_FACT_PREFIX,
  MAX_ANSWER_CHARS,
  MONEY_PROMISE,
  VENDOR_NAMES,
};
