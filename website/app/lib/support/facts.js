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
const { factClaims } = require('./numbers');

const STOPWORDS = new Set((
  'a an and are as at be but by can could do does did for from get got had has have how i if in into is it its ' +
  'me my of on or our please so that the their them then there these they this to us was we were what when ' +
  'where which who why will with would you your yours about any also just much many more most some than very ' +
  'tell know want need like gatetest'
).split(' '));

/** Lower-case word stems: "refunds" → "refund", "scanning" → "scan". */
function terms(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9+$]+/g, ' ')
    .split(' ')
    .filter((w) => w && !STOPWORDS.has(w))
    .map(stem);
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

function indexFact(f) {
  const strong = new Set([...terms(f.title), ...f.names.flatMap(terms)]);
  const weak = new Set(terms(f.text));
  const hints = new Set((TOPIC_HINTS[f.topic] || []).map(stem));
  return { fact: f, strong, weak, hints };
}

let INDEX = null;
function index() {
  if (!INDEX) INDEX = SHEET.facts.map(indexFact);
  return INDEX;
}

/** Minimum score for a fact to count as "about" the question. */
const MIN_SCORE = 3;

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
  const scored = [];
  for (const entry of pool) {
    let score = 0;
    for (const t of q) {
      if (entry.strong.has(t)) score += 3;
      else if (entry.weak.has(t)) score += 1;
      if (entry.hints.has(t)) score += 1;
    }
    if (score >= MIN_SCORE) scored.push({ fact: entry.fact, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.fact.id.localeCompare(b.fact.id))
    .slice(0, limit);
}

/** Every generated fact, in sheet order. */
function allFacts() {
  return SHEET.facts;
}

/**
 * Facts that only exist at runtime, each built from the module that owns
 * the state. Shape is identical to a generated fact (claims included).
 *
 * @param {{ env?: object }} [opts]
 */
function runtimeFacts({ env = process.env } = {}) {
  // eslint-disable-next-line global-require
  const { salesPaused, SALES_PAUSED_MESSAGE, SALES_OPEN_LINE } = require('../sales-pause');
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
  terms,
  retrieve,
  allFacts,
  runtimeFacts,
  factMap,
};
