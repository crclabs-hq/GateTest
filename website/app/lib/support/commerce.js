'use strict';
/**
 * THE COMMERCE LEXICON of the support agent: one definition, imported
 * (fix/support-money-escapes, round 4 of the review of PR 7291).
 *
 * Rounds 1 to 3 each closed the phrasings the review had found around
 * purchases, plans and sign-ups ("help w/ purchase", "the plan I'm on",
 * "I'm on continuous") and the next round found another. The class is closed
 * here by structure, not by phrasing:
 *
 *   COMMERCE IS TEMPLATE-ONLY. A message that holds ANY term of this lexicon
 *   is answered automatically only when the WHOLE message matches an anchored
 *   answer-template (money-signal.js ANSWER_TEMPLATES, intent.js
 *   PLAIN_TEMPLATES howToPay). Anything else that holds a term goes to a
 *   person, with a ticket (default-deny.js). A template is a closed grammar;
 *   a frame, a possessive, a second clause, "I'm on", "help with" or "about"
 *   added to it matches no template, so the frame cannot change the outcome:
 *   the lexicon does not have to list a single frame.
 *
 * The lexicon holds the words of buying, owning and managing what is sold
 * (purchase, order, plan, subscription, sign up, upgrade, credit, code, key,
 * licence, seat, invoice, receipt, billing ...) and the NAME of everything
 * that is sold. The names are not typed here: they are read from the tier
 * facts of the generated fact sheet (scripts/generate-support-facts.js, from
 * checkout-tiers.ts), so a tier added tomorrow is a commerce term the moment
 * it has a fact. "enterprise" is the one name with no tier fact (it is
 * contact-based, not a checkout tier).
 *
 * Facts follow the same rule: a fact about the commerce (every pricing and
 * refund fact, every tier fact, the sales status, the customer's own
 * subscription) may be quoted only for a message that matched a template
 * (default-deny.js isMoneyFact, touchesMoney).
 *
 * This file depends on nothing but the generated sheet, so every module that
 * needs to know what is commerce can import it.
 */

const SHEET = require('../../data/support-facts.json');

// ------------------------------------------------------------------ tier names

const norm = (s) => String(s || '').toLowerCase().replace(/[—–-]+/g, ' ').replace(/\s+/g, ' ').trim();

// Words that make up a tier's name without naming the tier ("Scan + Fix",
// "Website Scan - Full Report", "GateTest MCP"): structure, not identity.
const STRUCTURE_WORDS = new Set(['scan', 'scans', 'fix', 'and', 'plus', 'report', 'health', 'check', 'gatetest', 'hosted', 'the', 'a']);
// Names that are a product area before they are a tier: "website" and
// "wordpress" alone are not a purchase ("does it scan a WordPress site"), but
// "website scan" and "wordpress health check" are, as whole phrases.
const AREA_WORDS = new Set(['website', 'wordpress']);

const tierFacts = SHEET.facts.filter((f) => /^tier\./.test(f.id));
const tierNames = [...new Set(tierFacts.flatMap((f) => f.names).map(norm).map((n) => n.replace(/^gatetest\s+/, '')))];

/** Every word that names a tier on its own: "quick", "full", "forensic", "nuclear", "continuous", "mcp", and the areas "website" / "wordpress". */
const TIER_TOKENS = Object.freeze([...new Set(tierNames.flatMap((n) => n.split(/[^a-z0-9]+/)).filter((w) => w.length >= 3 && !STRUCTURE_WORDS.has(w)))].sort());
/** The names a customer can say a tier by on ONE word: a tier named by one word, or the first word of "<word> Scan", or an acronym ("MCP"). */
const TIER_SINGLE_WORDS = Object.freeze([...new Set([
  ...tierNames.filter((n) => /^[a-z0-9]+$/.test(n)),
  ...tierNames.map((n) => (/^([a-z0-9]+) scan$/.exec(n) || [])[1]).filter(Boolean),
  ...tierFacts.flatMap((f) => f.names).flatMap((n) => n.match(/\b[A-Z]{3,}\b/g) || []).map((w) => w.toLowerCase()),
  'enterprise',
].filter((w) => !AREA_WORDS.has(w)))].sort());
/** Multi-word names, read from the facts: "scan + fix", "website scan", "wordpress health check", "website full report". */
const TIER_PHRASES = Object.freeze(tierNames.filter((n) => /\s/.test(n)));

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const JOIN = String.raw`(?:\s*[+&/]\s*|\s+(?:and|plus)\s+|\s+|-)`;
/** A phrase as a pattern: the words in order, joined by a space, "+", "&", "/", "and", "plus" or "-". */
const phraseSource = (phrase) => phrase.split(/[^a-z0-9]+/).filter((w) => w && w !== 'and' && w !== 'plus').map(esc).join(JOIN);

/** The pattern source of one tier name, any spelling of its joiner. */
const TIER_NAME_SOURCE = [...TIER_PHRASES.map(phraseSource), ...TIER_SINGLE_WORDS.map(esc)].join('|');
/** The pattern source of a word that names a tier or a tier's area (for the answer-template vocabulary). */
const TIER_WORD_SOURCE = TIER_TOKENS.map(esc).join('|');

// ----------------------------------------------------------------- the words

// The words of buying, owning and managing what is sold. Stems, not forms.
const COMMERCE_WORDS = [
  String.raw`purchas\w*`, String.raw`buy\w*`, 'bought', 'sold', String.raw`sell\w*`,
  String.raw`order\w*`, 'plans?', 'tiers?', 'packages?',
  String.raw`subscri\w+`, String.raw`sign(?:ed|ing|s)?[\s-]*(?:me\s+|us\s+)?up`, String.raw`sign-?ups?`, String.raw`signed(?!\s+(?:out|in|off)\b)`, 'registered',
  String.raw`upgrad\w*`, String.raw`downgrad\w*`, String.raw`renew\w*`,
  String.raw`credits?`, 'coupons?', 'promos?', String.raw`promotion\w*`, 'vouchers?', String.raw`redeem\w*`,
  String.raw`keys?`, String.raw`licen[cs]\w*`, 'seats?',
  String.raw`invoic\w*`, 'receipts?', 'billing', 'billed', 'bills?', String.raw`check-?out`, String.raw`sales?`,
  String.raw`customers?`, String.raw`subscribers?`, String.raw`members?`, String.raw`membership\w*`,
  'free', 'trials?', 'paid', 'unpaid', 'prepaid',
  String.raw`(?:more|extra|another|additional|new|second|spare|top[- ]?up)\s+(?:\w+\s+)?(?:scans?|reports?|fix(?:es)?|runs?|checks?)`,
  String.raw`account\s+(?:plan|tier|type|level|status|balance)`,
];

// "code" is a coupon only beside a coupon word or an action on it: "my code" is, in "do you keep my code", the customer's source.
const CODE_SOURCE = [
  String.raw`(?:apply|redeem|enter|type|paste|submit|input)\s+(?:a\s+|an\s+|the\s+|my\s+|this\s+|that\s+|our\s+)?(?:\w+\s+)?codes?`,
  String.raw`(?:have|has|had|got|received|get|was\s+given|was\s+sent)\s+(?:a|an|the|another)\s+(?:\w+\s+)?codes?`,
  String.raw`(?:promo|promotion|promotional|coupon|discount|voucher|referral|gift|access|invite|invitation|activation|offer|sale|redeem|redemption|partner|affiliate)\s+codes?`,
  String.raw`codes?\s+(?:not\s+working|expired|invalid|rejected|declined|failed|did(?:n't|\s+not)\s+work|does(?:n't|\s+not)\s+work|won't\s+work)`,
  String.raw`^\W*codes?\W*$`,
].join('|');

// "quick question", "a quick one": the English word, not the Quick Scan. Only this word
// has a common non-tier use; it is set aside before matching and nothing else is.
const QUICK_IDIOM = /\bquick\s+(?:question|q|qn|query|one|favou?r|note|ask|help)s?\b/gi;

const COMMERCE = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${COMMERCE_WORDS.join('|')}|${TIER_NAME_SOURCE}|${CODE_SOURCE})(?![\p{L}\p{N}])`, 'iu');
const COMMERCE_G = new RegExp(COMMERCE.source, 'giu');

// Stems a spaced, dotted or misspelt spelling still holds: found inside the
// message with every non-letter removed (6+ letters), or within one edit of a
// word (7+ letters). The same two shapes the money signal reads (money-signal.js).
const SQUASH_STEMS = Object.freeze(['purchas', 'subscri', 'upgrade', 'downgrade', 'checkout', 'invoice', 'receipt', 'coupon', 'voucher', 'license', 'licence', 'renewal', 'membership', ...TIER_SINGLE_WORDS.filter((w) => w.length >= 6)]);
const FUZZY_STEMS = Object.freeze(['purchase', 'purchased', 'subscription', 'subscribe', 'subscriber', 'upgrade', 'downgrade', 'checkout', 'invoice', 'receipt', 'voucher', 'license', 'licence', 'renewal', 'membership', ...TIER_SINGLE_WORDS.filter((w) => w.length >= 6)]);
// Ordinary words one edit from a stem above.
const NOT_A_MISSPELLING = new Set(['invoked', 'invoiced', 'licensed', 'licenses', 'licences', 'purchases', 'receipts', 'vouchers', 'subscribed', 'subscribes', 'upgraded', 'upgrades', 'renewals']);

/** Optimal-string-alignment distance (adjacent swaps count one), stopping past `max`. The one definition. */
function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

function misspeltCommerceWord(word) {
  const w = String(word || '').toLowerCase();
  if (w.length < 7 || !/^[a-z]+$/.test(w) || NOT_A_MISSPELLING.has(w)) return false;
  return FUZZY_STEMS.some((s) => s.length >= 7 && s !== w && editDistance(w, s, 1) <= 1);
}

/**
 * The commerce terms in a message, lower-cased and de-duplicated. The caller
 * passes the message as the support agent reads it (NFKC, look-alike letters
 * folded, spaced letters joined: default-deny.js `read`).
 *
 * @param {string} text
 * @returns {string[]} empty when the message holds no commerce term
 */
function commerceTerms(text) {
  const t = String(text || '').normalize('NFKC').replace(QUICK_IDIOM, ' ');
  const found = new Set((t.match(COMMERCE_G) || []).map((m) => m.toLowerCase().replace(/\s+/g, ' ')));
  const letters = t.toLowerCase().replace(/[^a-z]+/g, '');
  for (const s of SQUASH_STEMS) if (letters.includes(s)) found.add(s);
  for (const w of t.toLowerCase().match(/[a-z]+/g) || []) if (misspeltCommerceWord(w)) found.add(w);
  return [...found];
}

/** Does the message hold any commerce term? */
function isCommerce(text) {
  return commerceTerms(text).length > 0;
}

module.exports = {
  COMMERCE,
  commerceTerms,
  isCommerce,
  editDistance,
  TIER_TOKENS,
  TIER_SINGLE_WORDS,
  TIER_PHRASES,
  TIER_NAME_SOURCE,
  TIER_WORD_SOURCE,
};
