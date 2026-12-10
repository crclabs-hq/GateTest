'use strict';
/**
 * The support answer engine (Craig 2026-10-22, "rebuild" 2026-10-25): cheap
 * model first, the top model on stated criteria, a person when neither can
 * choose an answer — and no model at all unless the budget allows one.
 *
 * THE MODEL NEVER WRITES CUSTOMER-FACING TEXT (the orchestrator's decision
 * after round 2 of the adversarial review of #6987). It returns a choice —
 * an intent and the ids of the facts that answer the question — and the
 * reply is assembled here from fixed copy (copy.js) and those facts' stored
 * text, verbatim (factLine). An invented price, a synonym for "free", a
 * citation borrowed for an unrelated claim, a second claim riding a true
 * one or a promise that money moved cannot be shown: no model sentence is.
 *
 * One turn, in order:
 *   1. TRIAGE (intent.js, on the customer's message, no model): empty / too
 *      long / pasted credential / injection / another account / money
 *      action (asked for, or reported as done by anyone) / "a person
 *      please" are answered by fixed copy. Money actions and requests for a
 *      person hand the conversation off; refusals do not, unless the refused
 *      message also carries money or commerce (then the refusal text is said
 *      and the same reply is a money hand-off).
 *   2. RETRIEVE the facts the question is about (facts.js) — the answer of
 *      last resort, and the whole answer when no model may run.
 *   2b. THE DEFAULT-DENY GATE (default-deny.js): a question is answered
 *      automatically only if it is positively understood (an anchored
 *      template, or a confident match to NON-money facts that account for
 *      every word in it). Anything else — no confident match, a money topic,
 *      a word nothing explains — is handed to a person, with a ticket, and
 *      never reaches a model. A model's choice that touches a money fact the
 *      message did not earn is a hand-off to a person too.
 *   3. GATE (budget.js) before EVERY model call, pricing that call's worst
 *      case. Refused → the retrieval answer, the honest model state
 *      (off / capped / unavailable), and a hand-off to a person.
 *   4. TIER 1 (SUPPORT_MODEL) chooses. Its choice is used only if it
 *      VALIDATES (validateChoice: a known intent; for "answer", one to
 *      MAX_CHOSEN_FACTS ids that all name a fact of this request) and the
 *      model is confident.
 *   5. ESCALATE to SUPPORT_ESCALATION_MODEL when, and only when, tier 1:
 *        E1 reported confidence "low";
 *        E2 made a choice that failed validation (an unknown id, an empty
 *           answer, too many ids);
 *        E3 failed to produce a choice (HTTP or network error, truncation,
 *           unparsable or off-schema output — prose included).
 *      A tier-1 refusal or "out_of_scope" does NOT escalate: a message one
 *      model declined is not re-sent to a dearer one.
 *   6. The escalation's choice is used under the same validation; anything
 *      else is the retrieval answer and a hand-off (the "a person" path).
 *
 * Every model call is reserved in the conversation/IP counters BEFORE it is
 * sent and booked in the ledger after (budget.js), so a call that times out
 * still counts toward the caps.
 *
 * The caller (the chat route) owns: the conversation store (history comes
 * from it, never from the client), the counters, the control row, the
 * ticket for a hand-off, and composing the final text with copy.compose().
 */

const { classify } = require('./intent');
const { retrieve, runtimeFacts, factMap } = require('./facts');
const { automationVerdict, retrievalQuestions, forcedFacts, touchesMoney } = require('./default-deny');
const budget = require('./budget');
const model = require('./model');
const { checkServerSpend } = require('../server-spend-guard');
const { COPY } = require('./copy');
const { SUPPORT_EMAIL } = require('../site-url');
const { loggedFailure } = require('../api-error');

const FACTS_ONLY_LIMIT = 3;

/** Own-account facts must use this id prefix — the generated sheet never does. */
const OWN_FACT_PREFIX = 'own.';

/** A fact as the customer sees it: its stored text, verbatim, and its page. The one rendering. */
function factLine(f) {
  return `- ${f.text} (${f.url})`;
}

/**
 * Is a model's choice usable? Shape was checked by model.parseResponse;
 * this checks it against the facts of THIS request.
 *
 * @param {{ intent: string, factIds: string[] }} choice
 * @param {Map<string, object>} facts
 * @returns {{ ok: boolean, ids: string[], problems: string[] }}
 */
function validateChoice(choice, facts) {
  const problems = [];
  if (!choice || !model.INTENTS.includes(choice.intent)) return { ok: false, ids: [], problems: ['invalid intent'] };
  const ids = [...new Set(Array.isArray(choice.factIds) ? choice.factIds : [])];
  for (const id of ids) if (typeof id !== 'string' || !facts.has(id)) problems.push(`unknown fact: ${String(id).slice(0, 60)}`);
  if (choice.intent === 'answer' && ids.length === 0) problems.push('an answer with no facts');
  if (ids.length > model.MAX_CHOSEN_FACTS) problems.push(`more than ${model.MAX_CHOSEN_FACTS} facts`);
  if (choice.intent === 'out_of_scope' && ids.length > 0) problems.push('out_of_scope with facts');
  return { ok: problems.length === 0, ids, problems };
}

/** The fixed connective for chosen facts: the account line only when every one is the customer's own. */
function leadFor(chosen) {
  return chosen.length > 0 && chosen.every((f) => f.id.startsWith(OWN_FACT_PREFIX)) ? COPY.accountLead : COPY.factsIntro;
}

/** A model-chosen answer: the lead and the chosen facts, verbatim, with the sales status when a price is among them. */
function assembleAnswer(ids, facts, runtime) {
  const chosen = withSalesStatus(ids.map((id) => ({ fact: facts.get(id) })), runtime).map(({ fact }) => fact);
  return {
    text: [leadFor(chosen), ...chosen.map(factLine)].join('\n'),
    citations: chosen.map(citationOf),
  };
}

/**
 * The answer of last resort: retrieved facts, verbatim, each with its page.
 * With no fact to quote, the reply is the fixed "can't answer" line (the
 * caller's hand-off line then gives the address) — never a model-state
 * lead alone, which reads as if an answer were coming. `cannotAnswer:
 * false` keeps the lead as given (the money hand-off, whose lead already
 * says what happens next).
 */
function factsOnlyBody(retrieved, lead, { cannotAnswer = true } = {}) {
  // Runtime facts (the sales status) ride along without taking a slot.
  const runtime = retrieved.filter(({ fact }) => fact.id.startsWith('runtime.'));
  const picked = [...runtime, ...retrieved.filter(({ fact }) => !fact.id.startsWith('runtime.')).slice(0, FACTS_ONLY_LIMIT)];
  if (picked.length === 0) return { text: cannotAnswer ? COPY.unchecked : (lead || ''), citations: [] };
  const lines = [];
  if (lead) lines.push(lead);
  lines.push(COPY.factsIntro);
  for (const { fact } of picked) lines.push(factLine(fact));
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

/** What retrieval finds for a message: the union over the questions default-deny.js reads it as (usually just the message). */
function retrieveAll(message, extra) {
  const seen = new Map();
  // A sales-status question is answered from the status whatever the words in it retrieved (default-deny.js forcedFacts).
  for (const fact of forcedFacts(message, extra)) seen.set(fact.id, { fact, score: Infinity });
  for (const q of retrievalQuestions(message)) {
    for (const hit of retrieve(q, { extra })) if (!seen.has(hit.fact.id) || seen.get(hit.fact.id).score < hit.score) seen.set(hit.fact.id, hit);
  }
  return [...seen.values()].sort((a, b) => b.score - a.score || a.fact.id.localeCompare(b.fact.id));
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
 *   counters?: {
 *     read: Function,
 *     reserve: (k: object) => Promise<{ ok: true, holdId?: unknown } | { ok: false, reason: string }>,
 *     settle?: (k: { hold: object, now: Date, actualMicros: number }) => Promise<void>,
 *   },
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
  const retrieved = triage.intent === 'question'
    ? withSalesStatus(retrieveAll(input.message, extra), runtime)
    : [];

  // A money hand-off quotes NO fact (round 4 of PR 7291): a message that asks for money to move matched no answer-template,
  // and the commerce (pricing, refunds, tiers, the sales status) is quoted only for a template. The line says what happens next.
  const moneyBody = () => ({ text: COPY.moneyAction, citations: [] });

  // A refusal that also carries money or commerce (intent.js `money`): the refusal text is still true ("we can't act on another account
  // here"), and the money ask is not lost with it - the same reply is a money hand-off that files a ticket (round 6 of PR 7291). A
  // ticket does no account lookup, so filing it is safe; a pasted credential is never stored (chat-handler.js stores the marker).
  const refuse = (text) => (triage.money
    ? result('handoff', { text: `${text}\n\n${COPY.moneyAction}`, handoff: { reason: 'money_action', detail: `refused-${triage.intent}` }, intent: triage.intent })
    : result('refused', { text, intent: triage.intent }));

  switch (triage.intent) {
    case 'empty': return result('invalid', { text: COPY.empty, intent: triage.intent });
    case 'too_long': return result('invalid', { text: COPY.tooLong, intent: triage.intent });
    case 'credential': return refuse(COPY.credential);
    case 'injection': return refuse(COPY.scope);
    case 'other_account': return refuse(COPY.otherAccount);
    case 'money_action': return result('handoff', { ...moneyBody(), handoff: { reason: 'money_action' }, intent: triage.intent });
    case 'human_request': return result('handoff', { text: COPY.humanRequest, handoff: { reason: 'requested' }, intent: triage.intent });
    // A script triage cannot read: one fixed line, no facts, no model.
    case 'unsupported_language': return result('handoff', { text: COPY.unsupportedLanguage, handoff: { reason: 'unsupported_language' }, intent: triage.intent });
    default: break;
  }

  // THE GATE. Past this line a message is a question the agent positively
  // understood; before it, it is a person's.
  const verdict = automationVerdict(input.message, retrieved);
  const calls = [];
  /** A hand-off to a person for a message the agent did not positively understand (files a ticket in the agent path). */
  const personHandoff = (text = COPY.notUnderstood, detail = verdict.reason) => result('handoff', { text, handoff: { reason: 'not_understood', detail }, calls, intent: 'question' });
  if (!verdict.allow) return personHandoff();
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
    // Reserve BEFORE sending: the store re-checks the conversation cap, the
    // per-IP cap and the daily cap (today's spend + held worst cases + this
    // one) in one atomic statement each, and holds this call's worst case
    // against the day until settle() releases it after booking.
    let hold;
    try {
      hold = await deps.counters.reserve({
        conversationId: input.conversationId, ipKey: input.ipKey, now, tier: tierName,
        caps: gate.caps, worstCaseMicros: worst, spentMicros: gate.spentMicros, capMicros: gate.capMicros,
      });
    } catch (err) {
      // The call cannot be counted, so it is not made.
      return { gated: { allowed: false, reason: budget.REASON_COUNTERS_UNAVAILABLE, state: 'unavailable', detail: { error: loggedFailure('support-engine', err, 'the counters could not be read') } } };
    }
    if (!hold || hold.ok !== true) {
      const reason = hold && typeof hold.reason === 'string' ? hold.reason : budget.REASON_COUNTERS_UNAVAILABLE;
      return { gated: { allowed: false, reason, state: budget.modelStateFor(reason) } };
    }
    const route = tierName === 'answer' ? budget.ROUTE_ANSWER : budget.ROUTE_ESCALATE;
    const spendCheck = (deps.spendGuard && deps.spendGuard.checkServerSpend) || checkServerSpend;
    const sent = await model.send(req, { fetch: deps.fetch || fetch, apiKey: deps.apiKey, meter: { check: () => spendCheck({ sql: deps.sql, now }) } });
    const call = { tier: tierName, model: req.tier.model, route, worstCaseMicros: worst, outcome: null, booked: [] };
    calls.push(call);
    if (sent.response) {
      call.booked = await budget.recordSupportSpend({ sql: deps.sql, route, response: sent.response, requestedModel: req.tier.model, now });
    }
    // Release the hold once the real cost is in the ledger. Best-effort: a
    // hold that is never released only tightens today's cap, never loosens it.
    if (typeof deps.counters.settle === 'function') {
      try { await deps.counters.settle({ hold, now, actualMicros: call.booked.reduce((n, b) => n + (b.usdMicros || 0), 0) }); } catch { /* error-ok — an unreleased hold errs toward spending less, and lapses with the day */ }
    }
    if (!sent.ok) { call.outcome = sent.outcome; return { failed: sent.outcome }; }
    const parsed = model.parseResponse(sent.response);
    if (!parsed.ok) { call.outcome = parsed.outcome; return { failed: parsed.outcome }; }
    const checked = validateChoice(parsed, facts);
    call.outcome = checked.ok ? 'valid' : 'invalid';
    call.problems = checked.problems;
    return { parsed, checked };
  }

  const fallBack = (lead, extraFields = {}) => {
    const body = factsOnlyBody(verdict.facts, lead);
    return result('facts_only', { ...body, handoff: { reason: extraFields.handoffReason || 'unanswered' }, calls, intent: 'question', ...extraFields.fields });
  };
  const gatedResult = (gate) => {
    const lead = gate.state === 'off' ? COPY.modelOff : gate.state === 'capped' ? COPY.modelCapped : COPY.modelUnavailable;
    return fallBack(lead, { handoffReason: 'model_unavailable', fields: { modelState: gate.state, notChecked: gate.reason } });
  };
  const moneyHandoff = () => result('handoff', { ...moneyBody(), handoff: { reason: 'money_action' }, calls, intent: 'question' });

  /**
   * What a VALID choice decides, or null to escalate (tier 1) / fall back
   * (escalation). out_of_scope and money_action are final at any
   * confidence; an answer or a hand-off is taken only when confident.
   */
  const decide = ({ parsed, checked }, tierName) => {
    if (!checked.ok) return null; // E2
    // A commerce fact (pricing, refunds, a tier, the sales status) the message did not earn - one that is not an answer-template's
    // own to quote - whatever the model said it was. Only the facts the verdict itself allowed count as retrieved.
    if (touchesMoney(checked.ids, facts, { unlocked: verdict.unlocked, retrievedIds: new Set(verdict.facts.map(({ fact }) => fact.id)) })) return moneyHandoff();
    if (parsed.intent === 'out_of_scope') return personHandoff(COPY.notUnderstood, 'model-out-of-scope');
    if (parsed.intent === 'money_action') return moneyHandoff();
    if (parsed.confidence !== 'high') return null; // E1
    if (parsed.intent === 'needs_person') return personHandoff(COPY.notInFacts, 'model-needs-person');
    return result('answered', { ...assembleAnswer(checked.ids, facts, runtime), calls, intent: 'question', modelState: tierName });
  };

  // Tier 1.
  const first = await attempt('answer');
  if (first.gated) return gatedResult(first.gated);
  if (first.parsed) {
    const decided = decide(first, 'answer');
    if (decided) return decided;
  } else if (first.failed === 'refusal') {
    return personHandoff(COPY.notUnderstood, 'model-refusal');
  }
  // E1, E2 and E3 (no parsed choice) escalate.

  // Escalation.
  const second = await attempt('escalate');
  // The first tier was not confident and the second cannot or will not be:
  // the message was not positively understood, so a person has it.
  if (second.gated) {
    return { ...personHandoff(COPY.unchecked, 'escalation-unavailable'), modelState: second.gated.state, notChecked: second.gated.reason };
  }
  if (second.parsed) {
    const decided = decide(second, 'escalate');
    if (decided) return decided;
    return { ...personHandoff(COPY.unchecked, 'model-not-confident'), problems: second.checked.problems };
  }
  return personHandoff(COPY.unchecked, 'model-failed');
}

module.exports = {
  answerQuestion,
  validateChoice,
  assembleAnswer,
  factsOnlyBody,
  factLine,
  OWN_FACT_PREFIX,
};
