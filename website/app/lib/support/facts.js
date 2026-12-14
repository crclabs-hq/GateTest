'use strict';
/**
 * The support fact sheet at runtime: load it, look a fact up, and retrieve
 * the facts a question is about.
 *
 * The sheet itself is generated (scripts/generate-support-facts.js →
 * website/app/data/support-facts.json); nothing here adds a fact. Runtime
 * facts — state that only exists while the site runs, such as whether paid
 * checkout is open — are built here from the module that owns that state
 * (lib/sales-pause.js), never typed, and carry the same shape so the
 * citation check treats them exactly like generated ones.
 *
 * Retrieval is deterministic keyword scoring, not embeddings: the sheet is a
 * few dozen facts, the same question must always retrieve the same facts
 * (tests pin it), and the retrieval-only answer — the one a customer gets
 * when no model may be called — must be explainable line by line.
 */

const SHEET = require('../../data/support-facts.json');
const PRICE_ORDER = new Map(SHEET.facts.filter((f) => f.id.startsWith('price.')).map((f, i) => [f.id, i]));
const compareHits = (a, b) => b.score - a.score
  || (PRICE_ORDER.has(a.fact.id) && PRICE_ORDER.has(b.fact.id) ? PRICE_ORDER.get(a.fact.id) - PRICE_ORDER.get(b.fact.id) : 0)
  || a.fact.id.localeCompare(b.fact.id);
const { factClaims } = require('./numbers');
const { salesPaused, SALES_PAUSED_MESSAGE, SALES_OPEN_LINE } = require('../sales-pause');
const { payQuestionKind } = require('./intent');

const STOPWORDS = new Set((
  'a an and are as at be but by can could do does did for from get got had has have how i if in into is it its ' +
  'me my of on or our please so that the their them then there these they this to us was we were what when ' +
  'where which who why will with would you your yours about any also just much many more most some than very ' +
  'tell know want need like gatetest ' +
  // Conversational filler: a greeting is not part of what is asked, and
  // would otherwise count against a fact under the coverage rule below.
  'hi hello hey hiya thanks thank cheers wondering wonder question there ' +
  // "Does it work with X?": no fact is ABOUT working, but one says "work"
  // in passing, and "Does the scan work offline?" quoted it.
  'work works working worked ' +
  // Contractions split at the apostrophe leave a stem that is not a word
  // ("doesn't" -> "doesn"), which counted as a term no fact has (GT-F.13).
  'doesn didn don isn aren wasn weren won wouldn couldn shouldn hasn haven hadn ' +
  // Asking for a list of what the sheet holds: "show me all your prices",
  // "price list". The thing asked for is the other word.
  'all every show list'
).split(' '));

/**
 * Words that name a kind of offering without saying which: "free plan?",
 * "Is there a free version?", "is there a free tier", "the cheapest plan".
 * They still score, but they do not count toward the coverage rule
 * (MIN_TERMS_MATCHED, below) and never qualify a fact alone — the question
 * is about the OTHER word. "Is there an enterprise plan?" is therefore a
 * question about "enterprise", which no fact covers. Stemmed forms.
 */
const GENERIC = new Set(['plan', 'version', 'tier', 'option', 'edition', 'package', 'offering']);

/**
 * Ways of asking the price, folded to the one term "price" — the word the
 * price facts' titles use. The one definition: terms() applies it to the
 * question AND to every fact and topic hint, so both sides agree.
 * "How much does it cost?", "pricing?" and "what are your fees" each had no
 * term a price fact matched ("much" is a stopword, "cost"/"fee" only topic
 * hints), and retrieved nothing. Phrases are folded before the split; words
 * after stemming. "charge" alone is NOT folded: chargebacks and disputed
 * charges are refund facts, not prices.
 */
const PRICE_PHRASES = /\b(?:how much|charge for|charges for)\b/g;
// A policy's start date is asked as "take effect" / "come into effect"; the
// fact's title says "effective" (GT-F.13). Folded like PRICE_PHRASES, on
// both sides. A login is a sign-in, which is what the session facts say.
const EFFECT_PHRASES = /\b(?:takes?|taking|took|comes?|coming|came|goes|going|went|go)\s+(?:in)?(?:to\s+)?effect\b/g;
const LOGIN_PHRASES = /\b(?:logins?|log-in|signins?|sign-in)\b/g;
// How long a session lasts, asked as its timeout or expiry. Only beside a
// session / login / sign-in: a bare "timeout" or "expire" ("does my API key
// expire") says nothing about sessions and quoted the AI retention fact.
const SESSION_NOUN = String.raw`(?:session|login|log[- ]?in|sign[- ]?in)s?`;
const SESSION_EXPIRY = new RegExp(String.raw`\b(?:${SESSION_NOUN}\s+(?:time[- ]?outs?|expir\w+|validity)|(?:time[- ]?outs?|expir\w+)\s+(?:of\s+)?(?:the\s+|my\s+|a\s+)?${SESSION_NOUN})\b`, 'g');
const SYNONYMS = Object.freeze({
  // A scan "finishing" is it completing (GT-F.13): the word the fact's title
  // uses. It opens nothing by itself (coverage still needs two of the
  // question's words).
  finish: 'complete',
  cost: 'price', pric: 'price', fee: 'price', pay: 'price',
  // "the cheapest plan" asks for prices.
  cheap: 'price', cheaper: 'price', cheapest: 'price', expensive: 'price',
  // The words the facts use for a period (fix/support-retrieval-routing):
  // "monthly plan price" → "US$49 per month"; "session length" → "How long
  // a sign-in lasts".
  monthly: 'month', length: 'long', duration: 'long',
  // fix/support-heldout: whether a refund is available ("what is not
  // refundable", "is a clean scan refundable") is a refund question. The
  // only synonym of four tried here that the held-out set
  // (tests/support-retrieval-heldout.json) showed generalising; the others
  // (timeout/expire → long, reach → contact, list/human as generic words)
  // answered the questions they were written for and nothing else, and
  // were dropped.
  refundable: 'refund', nonrefundable: 'refund',
});

/**
 * Synonyms that reach a fact without any money word in the question:
 * "finish" is "complete". The scan-did-not-complete refund fact therefore
 * answered "does the scan finish offline" (scan + the borrowed "complete":
 * two words, so the coverage rule was met) — a refund policy quoted at a
 * question about neither money nor failure (fix/support-money-escapes).
 * The money synonyms (price: cost, fee, pay; refund: refundable) are not
 * here: a question using one HAS a money word.
 */
const NEUTRAL_SYNONYMS = new Set(['finish']);
// A question that asks about a scan going wrong: the one case where "finish"
// is a refund-policy question ("what if my scan never finishes").
const FAILURE_CUE = /\b(?:never|fail\w*|crash\w*|stuck|hang\w*|hung|freez\w*|froze\w*|broke\w*|error\w*|time[- ]?out\w*|timed\s+out|abort\w*|incomplete)\b|n['’]t\b|\bnot\b/i;

/** The canonical terms a question holds ONLY through a neutral synonym: its literal words do not include them. */
function borrowedTerms(question) {
  const literal = new Set(String(question || '').toLowerCase().replace(/[^a-z0-9+$]+/g, ' ').split(' ').filter(Boolean).map(stem));
  const out = new Set();
  for (const k of NEUTRAL_SYNONYMS) if (literal.has(stem(k)) && !literal.has(SYNONYMS[k])) out.add(SYNONYMS[k]);
  return out;
}

function canonical(stemmed) {
  return Object.prototype.hasOwnProperty.call(SYNONYMS, stemmed) ? SYNONYMS[stemmed] : stemmed;
}

/** Lower-case word stems: "refunds" → "refund", "scanning" → "scan"; price synonyms → "price". */
function terms(text) {
  return String(text || '')
    .toLowerCase()
    .replace(PRICE_PHRASES, ' price ')
    .replace(EFFECT_PHRASES, ' effective ')
    .replace(SESSION_EXPIRY, ' session long ')
    .replace(LOGIN_PHRASES, ' sign in ')
    .replace(/[^a-z0-9+$]+/g, ' ')
    .split(' ')
    // A lone letter ("what's" → "what", "s") says nothing about the question.
    .filter((w) => w && (w.length > 1 || w === '$') && !STOPWORDS.has(w))
    .map((w) => canonical(stem(w)));
}

function stem(w) {
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('es') && /(?:ss|sh|ch|x)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

/** Question words that point at a topic even when the fact never uses them. */
const TOPIC_HINTS = Object.freeze({
  pricing: ['price', 'cost', 'much', 'pay', 'cheap', 'expensive', '$', 'usd', 'fee', 'charge'],
  refunds: ['refund', 'money', 'back', 'cancel', 'chargeback', 'dispute', 'charge'],
  plans: ['include', 'difference', 'tier', 'plan', 'which', 'feature', 'get'],
  privacy: ['data', 'privacy', 'store', 'keep', 'retention', 'code', 'train'],
  support: ['contact', 'email', 'human', 'person', 'support', 'help'],
  legal: ['legal', 'terms', 'law', 'policy', 'contract'],
  account: ['account', 'login', 'sign', 'session', 'logged'],
  product: ['module', 'check', 'scan', 'run', 'engine'],
});

/**
 * A hyphenated compound in a fact's text is one word, not two: "long-term"
 * in the refund policy is not about how long anything takes, and indexing
 * its halves let "what is the duration of a scan" ("duration" → "long")
 * quote that policy as if it answered (the review of PR 7011, fcc10bc8).
 * Text only: titles and names are short and say what they mean.
 */
function joinCompounds(text) {
  return String(text || '').replace(/\b([A-Za-z0-9]+)(?:-([A-Za-z0-9]+))+\b/g, (w) => w.replace(/-/g, ''));
}

function indexFact(f) {
  const strong = new Set([...terms(f.title), ...f.names.flatMap(terms)]);
  const weak = new Set(terms(joinCompounds(f.text)));
  const hints = new Set((TOPIC_HINTS[f.topic] || []).map((w) => canonical(stem(w))));
  return { fact: f, strong, weak, hints };
}

let INDEX = null;
function index() {
  if (!INDEX) INDEX = SHEET.facts.map(indexFact);
  return INDEX;
}

/**
 * Words that name ONE subject of the sheet: a term of some fact's names
 * whose facts all share one `subject` ("wordpress" → tier:wp_health,
 * "privacy" → the legal pages, "refund" → the refund policy). "scan" names
 * five tiers, so it is not one. Derived from the generated sheet, never
 * listed; runtime and account facts are not subjects (their names are ways
 * of asking, such as "buy", and the sales status rides along any answer).
 */
let SUBJECT_TERMS = null;
function subjectTerms() {
  if (SUBJECT_TERMS) return SUBJECT_TERMS;
  const subjects = new Map();
  for (const { fact } of index()) {
    for (const t of fact.names.flatMap(terms)) {
      if (GENERIC.has(t)) continue;
      if (!subjects.has(t)) subjects.set(t, new Set());
      subjects.get(t).add(fact.subject);
    }
  }
  SUBJECT_TERMS = new Set([...subjects].filter(([, s]) => s.size === 1).map(([t]) => t));
  return SUBJECT_TERMS;
}

/** Minimum score for a fact to count as "about" the question. */
const MIN_SCORE = 3;

/**
 * Minimum number of the question's distinct terms a fact must match (or
 * every term, when the question has fewer). One shared word is not an
 * answer: "Does GateTest scan COBOL?" matched every fact with "scan" in its
 * title, and "Do you support GitLab?" the support address — weakly related
 * facts quoted as if they answered. With none left, the reply says it
 * cannot answer and gives the address (engine.js factsOnlyBody).
 *
 * GENERIC words and topic hints do not count: a hint is a word the fact
 * never uses ("cancel" for the refund facts), so "how do I cancel a
 * running scan?" matched every refund fact with "scan" in its title on
 * "cancel" + "scan" — one real word.
 */
const MIN_TERMS_MATCHED = 2;

/**
 * The fallback, only when no fact meets the coverage rule: a fact whose
 * title or name is the ONLY one in the sheet to use one of the question's
 * words — "session" names session.length alone, "free" refunds.free-cli-tool
 * — and only when every other word of the question is one the sheet uses
 * somewhere (or a GENERIC word). A word the sheet never uses ("COBOL",
 * "GitLab", "enterprise", "weather") means the question is about something
 * no fact covers, and it gets the can't-answer line.
 */
const FALLBACK_MAX_FACTS_PER_TERM = 1;

function scoreEntry(entry, q) {
  let score = 0;
  const matched = new Set();
  const titled = new Set();
  for (const t of q) {
    if (entry.strong.has(t)) score += 3;
    else if (entry.weak.has(t)) score += 1;
    if (entry.hints.has(t)) score += 1;
    if (GENERIC.has(t)) continue;
    if (entry.strong.has(t) || entry.weak.has(t)) matched.add(t);
    if (entry.strong.has(t)) titled.add(t);
  }
  return { score, matched, titled };
}

/**
 * The facts most relevant to `question`, best first, each with its score.
 *
 * @param {string} question
 * @param {{ limit?: number, extra?: object[] }} [opts] extra: runtime/account facts to consider too
 * @returns {Array<{ fact: object, score: number }>}
 */
function retrieve(question, { limit = 4, extra = [] } = {}) {
  const q = terms(question);
  if (q.length === 0) return [];
  const pool = [...index(), ...extra.map(indexFact)];
  // How to pay (GT-F.13): the payment-model fact, or nothing when a method is
  // named - never a fact that only shares the words "credit card".
  const pay = payQuestionKind(question);
  if (pay === 'method') return [];
  if (pay === 'generic') {
    const model = pool.find(({ fact }) => fact.id === 'refunds.payment-model');
    return model ? [{ fact: model.fact, score: MIN_SCORE }] : [];
  }
  const specific = new Set(q.filter((t) => !GENERIC.has(t)));
  // A question of generic words only ("plans?") is about them.
  const needed = specific.size === 0 ? 1 : Math.min(MIN_TERMS_MATCHED, specific.size);
  const scoredAll = pool.map((entry) => ({ entry, ...scoreEntry(entry, q) }));
  let picked = scoredAll.filter(({ score, matched }) => score >= MIN_SCORE && (specific.size === 0 ? score > 0 : matched.size >= needed));
  // No fact is quoted through a neutral synonym alone (fix/support-money-escapes).
  const borrowed = borrowedTerms(question);
  if (borrowed.size > 0 && !FAILURE_CUE.test(String(question))) {
    picked = picked.filter(({ matched }) => [...matched].filter((t) => !borrowed.has(t)).length >= needed);
  }
  // A fact whose title names fewer of the question's words than the best
  // one's is a weaker answer, not a second one: "How much is a Quick Scan?"
  // quoted the Full and Forensic prices beside the Quick Scan's on "price"
  // + "scan". Titles, not text: a long fact mentions many words in passing.
  const best = Math.max(0, ...picked.map(({ titled }) => titled.size));
  picked = picked.filter(({ titled }) => titled.size === best);
  if (picked.length === 0 && specific.size > 1) picked = fallback(pool, scoredAll, specific, FAILURE_CUE.test(String(question)) ? new Set() : borrowed);
  // A question that names a subject the chosen facts never mention is about
  // that subject, and they do not answer it: "is wordpress free" quoted the
  // free CLI (the WordPress report costs US$19), "effective date of the
  // privacy policy" the REFUND policy's date. A wrong fact quoted with
  // confidence is worse than the can't-answer line (the review of PR 7011).
  const named = [...specific].filter((t) => subjectTerms().has(t));
  const mentions = (e, t) => e.strong.has(t) || e.weak.has(t) || e.hints.has(t);
  if (named.some((t) => !picked.some(({ entry }) => mentions(entry, t)))) picked = [];
  // And a fact of ANOTHER topic that mentions none of the named subjects does
  // not ride along with one that does (GT-F.13): "when does the privacy
  // policy take effect" quoted the REFUND policy's date beside the legal
  // pages. Same-topic facts stay ("difference between quick scan and full
  // scan": both plan facts).
  else if (named.length > 0) {
    const topics = new Set(picked.filter(({ entry }) => named.some((t) => mentions(entry, t))).map(({ entry }) => entry.fact.topic));
    picked = picked.filter(({ entry }) => topics.has(entry.fact.topic) || named.some((t) => mentions(entry, t)));
  }
  return picked
    .map(({ entry, score }) => ({ fact: entry.fact, score }))
    .sort(compareHits)
    .slice(0, limit);
}

function fallback(pool, scoredAll, specific, borrowed = new Set()) {
  const known = (t) => pool.some((e) => e.strong.has(t) || e.weak.has(t) || e.hints.has(t));
  if (![...specific].every(known)) return [];
  const distinctive = [...specific].filter((t) => !borrowed.has(t) && pool.filter((e) => e.strong.has(t)).length <= FALLBACK_MAX_FACTS_PER_TERM);
  const hits = scoredAll.filter(({ entry, score }) => score >= MIN_SCORE && distinctive.some((t) => entry.strong.has(t)));
  // Two different words each pulling a DIFFERENT fact is not one answer
  // (GT-F.13): "is my code used to train models" quoted the hosted-modules
  // fact on "code" and the payment model on "model" — no fact covers both
  // words (that is why the coverage rule failed), so each is a wrong fact
  // beside a question about neither. The can't-answer line instead. Facts of
  // ONE topic stay ("do you keep my code": the AI retention and the hosted
  // modules, both privacy).
  const claimed = distinctive.filter((t) => hits.some(({ entry }) => entry.strong.has(t)));
  const topics = new Set(hits.map(({ entry }) => entry.fact.topic));
  return claimed.length > 1 && topics.size > 1 ? [] : hits;
}

/** The hyphenated compounds of a message, joined and tokenised: "auto-fix" -> ["autofix"] (facts index them joined, joinCompounds). */
function compoundWords(message) {
  return (String(message || '').match(/\b[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+\b/g) || []).map((w) => ({ parts: terms(w), joined: terms(w.replace(/-/g, ''))[0] })).filter((c) => c.joined);
}

/**
 * Every term a fact uses (its title, names, topic hints and, unless
 * `text: false`, its text), through the one tokeniser. default-deny.js builds the vocabulary of the NON-money
 * facts from it: a message is answered only when every content word in it is
 * one the safe sheet knows (or a pure question-frame word). A word it has
 * never met is something the agent did not read — a complaint beside a
 * product question, another language, a money word nobody listed.
 */
function factVocabulary(fact, { text = true } = {}) {
  const e = indexFact(fact);
  // camelCase module names are words too: "unitTests" says "unit" and "tests".
  const camel = text ? terms(String(fact.text || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2')) : [];
  return new Set([...e.strong, ...(text ? e.weak : []), ...e.hints, ...camel]);
}

/**
 * The question's terms that are the hint words of a MONEY topic (pricing,
 * refunds): price, cost, fee, pay, charge, refund, back, cancel, dispute, $…
 * A question holding one is about money, and only an anchored answer-template
 * (money-signal.js) lets it be answered; a product question that merely
 * shares "quick" and "scan" with a price fact is not.
 */
function moneyQuestionTerms(question) {
  const hints = new Set(['pricing', 'refunds'].flatMap((t) => TOPIC_HINTS[t]).map((w) => canonical(stem(w))));
  return [...new Set(terms(question))].filter((t) => hints.has(t));
}

/**
 * Facts that only exist at runtime, each built from the module that owns
 * the state. Shape is identical to a generated fact (claims included).
 *
 * @param {{ env?: object }} [opts]
 */
function runtimeFacts({ env = process.env } = {}) {
  const text = salesPaused(env) ? SALES_PAUSED_MESSAGE : SALES_OPEN_LINE;
  const sales = {
    id: 'runtime.sales',
    topic: 'pricing',
    subject: 'sales',
    names: ['buy', 'purchase', 'checkout', 'on sale', 'available'],
    title: 'Whether paid plans can be bought right now',
    text,
    source: 'website/app/lib/sales-pause.js#salesPaused',
    url: '/pricing',
  };
  return [{ ...sales, claims: factClaims(sales) }];
}

/**
 * id → fact over the generated sheet plus any extra facts. An extra fact
 * may not reuse a generated id: a runtime or account fact that shadowed a
 * price fact would be a second definition of that price.
 */
function factMap(extra = []) {
  const map = new Map(SHEET.facts.map((f) => [f.id, f]));
  for (const f of extra) {
    if (map.has(f.id)) throw new Error(`support facts: extra fact ${f.id} would shadow a generated fact`);
    map.set(f.id, f);
  }
  return map;
}

module.exports = {
  SHEET,
  MIN_SCORE,
  MIN_TERMS_MATCHED,
  GENERIC,
  terms,
  retrieve,
  compareHits,
  factVocabulary,
  compoundWords,
  moneyQuestionTerms,
  runtimeFacts,
  factMap,
};
