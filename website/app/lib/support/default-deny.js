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
 *   3. No commerce fact is cited — in the retrieval answer, and also
 *      when a model chose the facts: a commerce fact (pricing, refunds, a tier
 *      and what it includes, the sales status, the customer's own
 *      subscription) may be cited only for a TEMPLATE message and only if the
 *      verdict itself allowed it.
 *
 * Round 4 of PR 7291 made the commerce template-only: a message that holds
 * ANY term of the commerce lexicon (commerce.js: purchase, order, plan,
 * subscription, sign up, upgrade, credit, code, key, licence, invoice,
 * billing ... and the name of everything sold) is answered only when the
 * WHOLE message is an anchored template. Nothing is listed about the frames
 * ("help with", "I'm on", "about", "question"): a frame added to a template is
 * no template, so it cannot matter what the frame is.
 *
 * Everything else goes to a PERSON: a real hand-off (engine.js personHandoff)
 * that files the ticket in the agent path and gives the address in the
 * stateless one — never the dead-end "can't answer" line.
 *
 * Money categories are derived, never listed per question: a fact is a
 * money fact unless its topic is on the SAFE list below. A topic added to the
 * sheet tomorrow is therefore a money topic until someone decides otherwise.
 */

const { answerTemplate, PRICE_AMOUNT, unreadShape, extraSignal, foldMixedScript, despace, leetFold } = require('./money-signal');
const { plainTemplate, foldForMatch } = require('./intent');
const { SHEET, terms, factVocabulary, compoundWords, moneyQuestionTerms, GENERIC } = require('./facts');
const { isCommerce } = require('./commerce');

/**
 * Topics whose facts are not about the commerce: what the engine does, data, the law, support, sign-in.
 * "plans" is NOT here (round 4 of PR 7291): what a tier includes is a fact about what is sold, and the
 * commerce is template-only (commerce.js), so it is quoted only for a message that matched a template.
 */
const SAFE_TOPICS = Object.freeze(new Set(['product', 'privacy', 'legal', 'support', 'account']));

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
const QUESTION_FRAME_WORDS = 'difference differences between versus vs compare comparison am is are was were been being today now right currently new newest latest current available until before after often usually always over under per each every total number count of in on at for to from with without within across around about into up down out off here there this that these those long short how many much few more less most least can could should would will might may must need needs apply applies applicable cover covers covered include includes included add adds added link links page pages list lists mean means meaning explain describe tell show getting country countries stay stays valid enable enabled disable disabled';

/**
 * Plain verbs and nouns of a product question that name no money and no
 * situation (fix/support-money-escapes round 3, over-routing: "does the full
 * scan contain the secrets module", "do you retain my code", "which provider
 * keeps it" went to a person because no non-money fact happened to use the
 * word). Each was reviewed one by one: none is a word of buying, paying,
 * owing, returning or complaining, and none is in a money lexicon (MONEY_TERMS,
 * the money-signal stems, the pricing/refund topic hints) - a test asserts the
 * last, so a word cannot be added here that a money rule reads. Run through the
 * same tokeniser, so "contains" and "containing" agree with "contain".
 */
const PLAIN_PRODUCT_WORDS = 'contain contains contained containing skip skips skipped source model models retain retains retained scanner scanners give gives keep keeps kept run runs running provider providers paused';
/** Every word the gate reads without a fact using it: the question frame and the plain product words. */
const FRAME_WORDS = `${QUESTION_FRAME_WORDS} ${PLAIN_PRODUCT_WORDS}`;

// How the agent reads a question: the words of the safe sheet, plus the frame.
const FRAME_TERMS = new Set(terms(FRAME_WORDS));

/**
 * Templates that are about the product, not about money: they pass words a money rule would stop, never a money fact.
 * (amountTier is not one: "what does the $29 scan do" is about a tier, and a tier's facts are commerce facts, quoted for any template.)
 */
const PRODUCT_TEMPLATES = Object.freeze(new Set(['aboutCode', 'aboutCodeIs']));

/**
 * Templates that ask what a tier CONTAINS, not what it costs ("what does the full scan include", "which modules does
 * the quick scan contain"). They may quote the tier's own facts and the sales status, never a price or a refund fact:
 * a price is quoted only when the template asks one.
 */
/**
 * The template that asks whether the commerce is open ("can I buy a scan right now", "is checkout open") is answered by
 * the sales status and nothing else: retrieval may find a tier or a price by the name in the question, and the status
 * is the answer to it either way (engine.js adds it, forcedFacts).
 */
const SALES_STATUS_TEMPLATES = Object.freeze(new Set(['buyNow']));
const SALES_STATUS_ID = 'runtime.sales';

/** The facts a template is ALWAYS answered from, whatever retrieval found: the sales status, for a sales-status question. */
function forcedFacts(message, extra = []) {
  return SALES_STATUS_TEMPLATES.has(unlockingTemplate(message)) ? extra.filter((f) => f.id === SALES_STATUS_ID) : [];
}

const CONTENT_TEMPLATES = Object.freeze(new Set(['tierWhat', 'tierModules', 'tierDifference', 'amountTier']));
const isContentFact = ({ fact }) => !fact.id.startsWith('runtime.') && fact.topic !== 'pricing' && fact.topic !== 'refunds';

// A customer talking about what happened to THEM and what did not: first person plus a negation
// ("I never signed up", "my card was not refunded", "I can't find my receipt"). That is a case,
// not a question about the product, whatever words in it the sheet knows.
const FIRST_PERSON = /\b(?:i|i'm|im|i've|ive|i'd|me|my|mine|we|we're|we've|our|ours|us)\b/i;
const NEGATION = /\b(?:never|not|no|nothing|none|nobody|cannot|without|(?:did|does|do|was|were|is|are|has|have|had|could|would|should|will|wo|ca)n?[’']?t|didnt|dont|doesnt|wasnt|isnt|arent|havent|hasnt|cant|wont)\b/i;
const complaintShape = (message) => FIRST_PERSON.test(message) && NEGATION.test(message);

// A customer talking about THEIR purchase, plan, order or account (fix/support-money-escapes round 3: "I have a
// question about my purchase", "my plan", "about my plan" were answered with the sales status line, and "I signed up"
// with how long a sign-in lasts). Whether the sheet knows the nouns is beside the point: a message about the
// customer's own commerce is a person's case, and a fact about the product is not an answer to it. A pure product
// question ("what does the continuous plan include") has none of these shapes and is read as before.
//   possessive    my / our / mine / ours / your / yours beside a commerce noun, anywhere in the message
//   situation     "I bought", "we signed up", "I have a question about", "I need help with" beside a commerce noun
//   sign-up       "I signed up", "sign me up", "how do I sign up": the sheet has no sign-up fact (sign-in is not it)
const COMMERCE_NOUN = String.raw`(?:purchases?|purchased|purchasing|plans?|orders?|ordered|subscri\w+|tiers?|accounts?|billing|bills?|invoices?|payments?|paid|sales?|checkout|membership|licen[cs]es?|seats?|renew\w*|upgrade\w*|downgrade\w*|receipts?)`;
const POSSESSIVE_COMMERCE = new RegExp(String.raw`\b(?:my|our|mine|ours|your|yours)\b[^.?!]*\b${COMMERCE_NOUN}\b|\b${COMMERCE_NOUN}\b[^.?!]*\b(?:my|our|mine|ours)\b`, 'i');
const SITUATION = String.raw`\b(?:i|we)(?:'ve|'d|'m|ve)?\s+(?:just\s+|already\s+|recently\s+)?(?:bought|purchased|ordered|paid|subscribed|upgraded|downgraded|joined|registered|renewed|enrolled|(?:have|had|got)\s+(?:a|an|the|some|another)\s+(?:question|problem|issue|query|concern|complaint)|(?:need|want|would\s+like|'d\s+like)\s+(?:some\s+)?(?:help|assistance|support)\b)`;
const SITUATION_COMMERCE = new RegExp(String.raw`${SITUATION}[^.?!]*\b${COMMERCE_NOUN}\b|\b${COMMERCE_NOUN}\b[^.?!]*${SITUATION}`, 'i');
const SIGN_UP = /\bsign(?:ed|ing|s)?[\s-]*(?:me\s+|us\s+)?up\b|\bsign-?ups?\b/i;
// How long the customer has left of something: a trial, a refund window, a plan, a sign-in. "how long do I have" matched the sign-in length
// fact and was answered with it (round 6 of PR 7291); what is left of the customer's own time is a person's case.
const TIME_LEFT = /\bhow\s+(?:long|much\s+time)\b[^.?!]*\b(?:do|have|am|are|will|would)\s+(?:i|we)\s+(?:still\s+)?(?:have|got|left)\b|\b(?:i|we)(?:'ve|\s+have)\s+(?:got\s+)?(?:how\s+long|how\s+much\s+time|(?:much\s+)?time\s+left)\b/i;
const personalMatter = (message) => {
  const m = String(message || '').replace(/[‘’]/g, "'");
  return POSSESSIVE_COMMERCE.test(m) || SITUATION_COMMERCE.test(m) || SIGN_UP.test(m) || TIME_LEFT.test(m);
};

/**
 * Is this fact about the commerce (refunds, pricing, billing, a tier and what it includes, the sales status,
 * the customer's own subscription, or any topic not known safe)? Such a fact may be quoted ONLY for a message
 * that matched an answer-template: in the stateless path (verdict.facts) and in the engine path (touchesMoney).
 * Named isMoneyFact for the money reserve's sake; it is the commerce fact test.
 */
function isMoneyFact(fact) {
  if (!fact || typeof fact.id !== 'string') return true;
  // Runtime facts (the sales status) are the state of the commerce itself.
  if (fact.id.startsWith('runtime.')) return true;
  if (OWN_MONEY.test(fact.id)) return true;
  // A fact about a tier, whatever its topic ("a hosted Full Scan runs 89 modules").
  if (typeof fact.subject === 'string' && fact.subject.startsWith('tier:')) return true;
  return !SAFE_TOPICS.has(fact.topic);
}

// What the safe (non-money) sheet NAMES: the words of its titles, names and
// topic hints - the subjects a question can be about - and not the words that
// merely appear in a sentence of some fact's text ("never", "up").
let SAFE_SUBJECTS = null;
function safeSubjects() {
  if (SAFE_SUBJECTS) return SAFE_SUBJECTS;
  SAFE_SUBJECTS = new Set();
  for (const fact of SHEET.facts) if (!isMoneyFact(fact)) for (const t of factVocabulary(fact, { text: false })) SAFE_SUBJECTS.add(t);
  return SAFE_SUBJECTS;
}

/**
 * The content words of the message that the chosen facts do not use, that the
 * safe sheet does not name, and that are not question framing. A word that
 * only occurs in the text of some OTHER fact does not make a message
 * understood ("how long does a sign-in last, I never signed up" is a sign-in
 * question with a complaint on it). `chosen` is the retrieved non-money facts
 * (runtime and account facts included), in full.
 */
function unknownTerms(message, chosen = []) {
  const vocab = new Set(safeSubjects());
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
  // Not a template: the commerce is template-only, and anything the gate cannot read goes to a person. These
  // run BEFORE retrieval is looked at, so the reason a person is asked for is the real one (it decides which
  // ticket reserve the hand-off files under: budget.js MONEY_ELIGIBLE_DETAILS).
  if (!unlocked) {
    const why = nonTemplateDenial(message);
    if (why) return deny(why);
  }
  if (!Array.isArray(retrieved) || retrieved.length === 0) return deny('no-confident-match');
  if (unlocked && PRODUCT_TEMPLATES.has(unlocked)) {
    // A product question that names an amount or a billing noun ("what does the billing module check"): the template lets the
    // words through; the facts quoted are the non-money ones it is about.
    const facts = retrieved.filter(({ fact }) => !isMoneyFact(fact));
    return facts.length > 0 ? { allow: true, reason: 'template', unlocked, facts } : deny('money-facts-only');
  }
  if (unlocked && SALES_STATUS_TEMPLATES.has(unlocked)) {
    const status = retrieved.filter(({ fact }) => fact.id === SALES_STATUS_ID);
    return status.length > 0 ? { allow: true, reason: 'template', unlocked, facts: status } : deny('no-confident-match');
  }
  if (unlocked && CONTENT_TEMPLATES.has(unlocked)) {
    // The tier's own facts, with the sales status beside them; no price or refund fact, and the status alone is no answer.
    const asked = retrieved.filter(({ fact }) => fact.id.startsWith('runtime.') || isContentFact({ fact }));
    return asked.some(isContentFact) ? { allow: true, reason: 'template', unlocked, facts: asked } : deny('money-facts-only');
  }
  if (unlocked) return { allow: true, reason: 'template', unlocked, facts: retrieved };
  const facts = retrieved.filter(({ fact }) => !isMoneyFact(fact));
  if (facts.length === 0) return deny('money-facts-only');
  const unknown = unknownTerms(message, facts.map(({ fact }) => fact));
  if (unknown.length > MAX_UNKNOWN_TERMS) return deny('unread-words');
  return { allow: true, reason: 'non-money-match', unlocked: null, facts };
}

/**
 * Why a message that matched no template may not be answered, or null. The reasons in budget.js
 * MONEY_ELIGIBLE_DETAILS are the ones that file under the money reserve.
 */
function nonTemplateDenial(message) {
  // Money may not be asked about, and the commerce is template-only.
  if (moneyQuestionTerms(message).length > 0) return 'money-question';
  const read = despace(foldMixedScript(String(message || '').normalize('NFKC').replace(/\p{Cf}/gu, '')));
  if (isCommerce(read) || isCommerce(leetFold(read))) return 'commerce-not-template';
  // Text the gate cannot read. A money SHAPE (a currency amount, sign or code, a money emoji, a money stem: the money signal again,
  // so the gate stands without classify) may be a person's money case and files under the money reserve ('unread-symbols'). A bare
  // number or a pictograph that is not money ("node 18 with 4 workers") is only text nothing explains: 'unread-shape', under the
  // not_understood sub-cap, so a flood of plain questions with a digit in them cannot drain the reserve (round 6 of PR 7291).
  const moneyShaped = (t) => extraSignal(t, foldForMatch(t), false);
  if (moneyShaped(read) || moneyShaped(leetFold(read))) return 'unread-symbols';
  if (unreadShape(read)) return 'unread-shape';
  if (complaintShape(read)) return 'complaint-shape';
  // The customer's own purchase, plan or account, or signing up: a person's, whatever facts matched.
  if (personalMatter(read)) return 'personal-matter';
  return null;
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

module.exports = { isMoneyFact, forcedFacts, unlockingTemplate, retrievalQuestions, automationVerdict, touchesMoney, SAFE_TOPICS, MAX_UNKNOWN_TERMS, FRAME_WORDS, unknownTerms };
