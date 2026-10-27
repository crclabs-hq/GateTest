'use strict';
/**
 * The support agent's automation gate — DEFAULT-DENY (fix/support-money-
 * escapes, round 2).
 *
 * Round 1 decided WHEN a message was money (word lists, then "any money
 * signal goes to a person unless a template"). The review ran ~700 variants
 * and 173 of the first 361 still got an automated answer: a signal list is
 * never finished — "I want my $ back", "chrged", "💰", "twenty nine",
 * "rescind", "chci své peníze" each said money in a way the lists did not.
 *
 * The gate now asks the opposite question. A message gets an AUTOMATED answer
 * only if ALL of these hold:
 *
 *   1. It is POSITIVELY understood: either the whole message matches an
 *      anchored answer-template (money-signal.js, intent.js plainTemplate —
 *      closed grammars no complaint can be appended to), or retrieval matched
 *      it to facts of a NON-money topic and those facts account for EVERY
 *      content word in it (a leftover word is something we did not read).
 *   2. It carries no money signal (intent.js classify; money-signal.js stays
 *      as defence in depth, not as the gate). Checked before this gate.
 *   3. No money-category fact is cited — in the retrieval answer, and also
 *      when a model chose the facts: a money fact may be cited only for a
 *      TEMPLATE message and only if retrieval itself found it.
 *
 * Everything else goes to a PERSON: a real hand-off (engine.js personHandoff)
 * that files the ticket in the agent path and gives the address in the
 * stateless one — never the dead-end "can't answer" line.
 *
 * Money categories are derived, never listed per question: a fact is a
 * money fact unless its topic is on the SAFE list below. A topic added to the
 * sheet tomorrow is therefore a money topic until someone decides otherwise.
 */

const { answerTemplate, PRICE_AMOUNT, unreadShape, wideSignal, foldMixedScript, despace, leetFold } = require('./money-signal');
const { plainTemplate } = require('./intent');
const { SHEET, terms, factVocabulary, compoundWords, moneyQuestionTerms, GENERIC } = require('./facts');

/** Topics whose facts move no money: what a scan does, the engine, data, the law, support, sign-in. */
const SAFE_TOPICS = Object.freeze(new Set(['plans', 'product', 'privacy', 'legal', 'support', 'account']));

/** The customer's own subscription is money-adjacent even though its topic is "account". */
const OWN_MONEY = /^own\.continuous/;

/**
 * Words of the question the safe vocabulary may leave unexplained. None: a
 * question with a word no non-money fact uses and that is not pure question
 * framing is not positively understood.
 */
const MAX_UNKNOWN_TERMS = 0;

/**
 * Question framing that names no subject and carries no money: how a
 * question is put, not what it is about. The ONLY words allowed beyond the
 * sheet's own vocabulary, and every one is a function word, never a noun or
 * verb of buying, paying, owing or complaining. Run through the sheet's
 * tokeniser so spelling variants agree.
 */
const FRAME_WORDS = 'difference differences between versus vs compare comparison am is are was were been being today now right currently still again also only other another same new newest latest current available until before after often usually always ever never over under per each every total number count of in on at for to from with without within across around about into up down out off here there this that these those long short how many much few more less most least can could should would will might may must need needs apply applies applicable cover covers covered include includes included add adds added link links page pages list lists mean means meaning explain describe tell show getting country countries stay stays valid enable enabled disable disabled';

// How the agent reads a question: the words of the safe sheet, plus the frame.
const FRAME_TERMS = new Set(terms(FRAME_WORDS));

/** Templates that are about the product, not about money: they pass words a money rule would stop, never a money fact. */
const PRODUCT_TEMPLATES = Object.freeze(new Set(['amountTier', 'aboutCode', 'aboutCodeIs']));

/** Is this fact in a money category (refunds, pricing, billing, a subscription, or any topic not known safe)? */
function isMoneyFact(fact) {
  if (!fact || typeof fact.id !== 'string') return true;
  // The sales status is a status line ("paid plans are paused"), not a price or a policy.
  if (fact.id === 'runtime.sales') return false;
  if (OWN_MONEY.test(fact.id)) return true;
  return !SAFE_TOPICS.has(fact.topic);
}

// The vocabulary of the safe (non-money) sheet; runtime and account facts the call carries join it per call.
let SAFE_VOCAB = null;
function safeVocabulary() {
  if (SAFE_VOCAB) return SAFE_VOCAB;
  SAFE_VOCAB = new Set();
  for (const fact of SHEET.facts) if (!isMoneyFact(fact)) for (const t of factVocabulary(fact)) SAFE_VOCAB.add(t);
  return SAFE_VOCAB;
}

/**
 * The content words of the message that no safe fact uses and that are not
 * question framing. `chosen` (the retrieved non-money facts, which include
 * runtime and account facts) widens the vocabulary for this message only.
 */
function unknownTerms(message, chosen = []) {
  const vocab = new Set(safeVocabulary());
  for (const fact of chosen) for (const t of factVocabulary(fact)) vocab.add(t);
  // "auto-fix" is one word the sheet indexes joined: its halves are known when the whole is.
  const known = new Set(compoundWords(message).filter((c) => vocab.has(c.joined)).flatMap((c) => c.parts));
  return [...new Set(terms(message))].filter((t) => !GENERIC.has(t) && !FRAME_TERMS.has(t) && !vocab.has(t) && !known.has(t));
}

/** The template a message matches that lets it be answered although it names money, or null. */
function unlockingTemplate(message) {
  const a = answerTemplate(message);
  if (a) return a;
  const p = plainTemplate(message);
  return p === 'howToPay' ? p : null;
}

// Each tier's own price, read from the price facts ("US$99" -> Full Scan).
const PRICE_BY_AMOUNT = (() => {
  const map = new Map();
  for (const f of SHEET.facts) {
    if (!f.id.startsWith('price.')) continue;
    const m = /US\$(\d+(?:\.\d+)?)/.exec(f.text);
    if (!m) continue;
    const key = String(Number(m[1]));
    if (!map.has(key)) map.set(key, []);
    map.set(key, [...map.get(key), f.names[0]]);
  }
  return map;
})();

const AMOUNT_RE = new RegExp(PRICE_AMOUNT, 'i');
// The amount and the noun after it ("$99 plan"): the tier's own name replaces both.
const AMOUNT_NOUN_RE = new RegExp(String.raw`${PRICE_AMOUNT}\s+(?:scan|plan|tier|report|subscription)`, 'i');

/**
 * What to retrieve for a message. Normally the message itself. For the
 * "what does the $99 plan include" template the amount is read as the tier(s)
 * that price belongs to (a price shared by two tiers asks about both).
 */
function retrievalQuestions(message) {
  const m = String(message || '').normalize('NFKC');
  if (answerTemplate(m) !== 'amountTier') return [m];
  const hit = AMOUNT_RE.exec(m);
  const n = hit && /(\d+(?:\.\d+)?)/.exec(hit[0].replace(/^us\s?/i, ''));
  const names = n ? PRICE_BY_AMOUNT.get(String(Number(n[1]))) : null;
  if (!names || names.length === 0) return [m];
  return names.map((name) => m.replace(AMOUNT_NOUN_RE, name).trim());
}

/**
 * May this message be answered automatically, and from which facts?
 *
 * @param {string} message the customer's message (already triaged as a question)
 * @param {Array<{ fact: object, score: number }>} retrieved what facts.retrieve found, sales status included
 * @returns {{ allow: boolean, reason: string, unlocked: string|null, facts: Array<{ fact: object, score: number }> }}
 */
function automationVerdict(message, retrieved) {
  const unlocked = unlockingTemplate(message);
  const deny = (reason) => ({ allow: false, reason, unlocked, facts: [] });
  if (!Array.isArray(retrieved) || retrieved.length === 0) return deny('no-confident-match');
  if (unlocked && PRODUCT_TEMPLATES.has(unlocked)) {
    // A product question that names an amount or a billing noun ("what does the $99 plan include"): the template lets the
    // words through; the facts quoted are the non-money ones it is about.
    const facts = retrieved.filter(({ fact }) => !isMoneyFact(fact));
    return facts.length > 0 ? { allow: true, reason: 'template', unlocked, facts } : deny('money-facts-only');
  }
  if (unlocked) return { allow: true, reason: 'template', unlocked, facts: retrieved };
  // Not a template: money may not be asked about, and no money fact is quoted.
  if (moneyQuestionTerms(message).length > 0) return deny('money-question');
  // Text the gate cannot read: an unexplained number or amount, a pictograph.
  // (And the money signal again, so the gate stands without classify.)
  const read = despace(foldMixedScript(String(message || '').normalize('NFKC').replace(/\p{Cf}/gu, '')));
  if (unreadShape(read) || wideSignal(read) || wideSignal(leetFold(read))) return deny('unread-symbols');
  const facts = retrieved.filter(({ fact }) => !isMoneyFact(fact));
  if (facts.length === 0) return deny('money-facts-only');
  const unknown = unknownTerms(message, facts.map(({ fact }) => fact));
  if (unknown.length > MAX_UNKNOWN_TERMS) return deny('unread-words');
  return { allow: true, reason: 'non-money-match', unlocked: null, facts };
}

/**
 * Does a chosen set of fact ids touch a money category in a way the message
 * did not earn? True when any id is a money fact and the message is not a
 * template, or the id is not one retrieval itself found.
 *
 * @param {string[]} ids
 * @param {Map<string, object>} factsById
 * @param {{ unlocked: string|null, retrievedIds: Set<string> }} verdict
 */
function touchesMoney(ids, factsById, { unlocked, retrievedIds }) {
  return ids.some((id) => isMoneyFact(factsById.get(id)) && !(unlocked && retrievedIds.has(id)));
}

module.exports = { isMoneyFact, unlockingTemplate, retrievalQuestions, automationVerdict, touchesMoney, SAFE_TOPICS, MAX_UNKNOWN_TERMS, FRAME_WORDS, unknownTerms };
