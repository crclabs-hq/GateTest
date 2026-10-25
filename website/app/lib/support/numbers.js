'use strict';
/**
 * Numeric claims — the ONE definition of "a price, number, date or limit"
 * in support text (Craig 2026-10-22: every price or number in an answer is
 * cited from the fact sheet).
 *
 * Two callers, one extractor, so they can never disagree about what a number
 * is:
 *   - scripts/generate-support-facts.js records, for every fact, the claims
 *     its text makes (`fact.claims`);
 *   - lib/support/citations.js extracts the claims an ANSWER makes and
 *     requires each one to be among the claims of a fact that sentence cites.
 *
 * A claim is a canonical token `kind:value`:
 *   money:29        "$29", "US$29", "$29.00", "29 USD", "29 dollars"
 *   percent:10      "10%", "10 percent"
 *   date:2026-05-18 "2026-05-18", "May 18, 2026", "18 May 2026"
 *   period:month    "/mo", "per month", "a month", "monthly" (and day/week/year/hour)
 *   number:7        any other figure, including "seven" and "7th"
 *
 * Deliberately over-inclusive: a spelled-out "seven" is a number, and so is
 * the "one" in "one free scan". The check that consumes these fails closed,
 * so a false claim costs an escalation, never an invented fact. The only
 * exclusions are phrases where the word carries no quantity at all ("no
 * one", "one of", "anyone"), and list markers at the start of a line, which
 * are formatting.
 */

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_RE = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';

const NUMBER_WORDS = Object.freeze({
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70,
  eighty: 80, ninety: 90, hundred: 100, thousand: 1000, million: 1000000, dozen: 12,
  once: 1, twice: 2, thrice: 3, half: 0.5,
});

// "one" reads as a quantity unless one of these phrases holds it. Ordinal
// words ("first", "second") are not in NUMBER_WORDS at all: "First, connect
// your repository" is sequencing, and an ordinal that does carry a policy
// ("your second scan") is caught by the sentence's other wording or not at
// all — the trade is recorded here so it is a decision, not an oversight.
const NON_QUANTITY_PHRASES = [
  /\bno one\b/gi, /\bone of\b/gi, /\bone another\b/gi, /\beach one\b/gi, /\bthis one\b/gi, /\bthat one\b/gi,
  /\bthe one\b/gi, /\bwhich one\b/gi, /\bone or more\b/gi,
];

const PERIOD_UNITS = ['hour', 'day', 'week', 'fortnight', 'month', 'year'];
const PERIOD_ADVERBS = Object.freeze({ hourly: 'hour', daily: 'day', weekly: 'week', fortnightly: 'fortnight', monthly: 'month', annually: 'year', yearly: 'year' });

/** "12,700" → "12700", "29.00" → "29", "2.50" → "2.5". Not a figure → null. */
function canonicalFigure(raw) {
  const s = String(raw).replace(/,/g, '');
  if (!/^\d+(?:\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return String(n);
}

function monthIndex(word) {
  const w = word.toLowerCase();
  return MONTHS.findIndex((m) => m.startsWith(w.slice(0, 3)));
}

function isoDate(y, m, d) {
  const mm = String(m + 1).padStart(2, '0');
  const dd = String(Number(d)).padStart(2, '0');
  return `${y}-${mm}-${dd}`;
}

/**
 * Blank out a matched span so a later, more general pattern does not count
 * it a second time (the "29" inside "$29" is the money claim, not a number).
 */
function consume(text, start, end) {
  return text.slice(0, start) + ' '.repeat(end - start) + text.slice(end);
}

/**
 * Every claim in `text`, in order of appearance, each `{ kind, value, token, raw }`.
 * Never throws; non-string input has no claims.
 *
 * @param {string} text
 * @returns {Array<{kind: string, value: string, token: string, raw: string, index: number}>}
 */
function extractClaims(text) {
  if (typeof text !== 'string' || !text) return [];
  let work = text;
  const out = [];
  const take = (re, build) => {
    re.lastIndex = 0;
    let m;
    const hits = [];
    while ((m = re.exec(work)) !== null) {
      hits.push({ m, index: m.index, end: m.index + m[0].length });
      if (m[0].length === 0) re.lastIndex += 1;
    }
    for (const h of hits) {
      const claim = build(h.m);
      if (claim) out.push({ ...claim, token: `${claim.kind}:${claim.value}`, raw: h.m[0], index: h.index });
      work = consume(work, h.index, h.end);
    }
  };

  // Formatting, not claims: list markers at the start of a line.
  work = work.replace(/^([ \t]*)(\d{1,2})([.)])[ \t]+/gm, (all) => ' '.repeat(all.length));
  for (const re of NON_QUANTITY_PHRASES) {
    work = work.replace(re, (all) => ' '.repeat(all.length));
  }

  // Dates first — "2026-05-18" would otherwise read as three numbers.
  take(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m) => ({ kind: 'date', value: `${m[1]}-${m[2]}-${m[3]}` }));
  take(new RegExp(`\\b(${MONTH_RE})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'gi'), (m) => ({ kind: 'date', value: isoDate(m[3], monthIndex(m[1]), m[2]) }));
  take(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_RE})\\.?,?\\s+(\\d{4})\\b`, 'gi'), (m) => ({ kind: 'date', value: isoDate(m[3], monthIndex(m[2]), m[1]) }));

  // Money: a currency mark before the figure, or a currency word after it.
  take(/(?:(?:\b(?:US|NZ|AU|CA))?\$|\bUSD\s*)\s?(\d[\d,]*(?:\.\d+)?)/gi, (m) => {
    const v = canonicalFigure(m[1]);
    return v === null ? null : { kind: 'money', value: v };
  });
  take(/\b(\d[\d,]*(?:\.\d+)?)\s*(?:USD|US dollars?|dollars?|bucks)\b/gi, (m) => {
    const v = canonicalFigure(m[1]);
    return v === null ? null : { kind: 'money', value: v };
  });

  take(/\b(\d[\d,]*(?:\.\d+)?)\s*(?:%|percent\b|per cent\b)/gi, (m) => {
    const v = canonicalFigure(m[1]);
    return v === null ? null : { kind: 'percent', value: v };
  });

  // Recurrence: "$49/mo", "per month", "a year", "monthly".
  take(/\/\s*(mo|month|yr|year|wk|week|day|hr|hour)\b/gi, (m) => ({ kind: 'period', value: normaliseUnit(m[1]) }));
  take(new RegExp(`\\b(?:per|a|an|each|every)\\s+(${PERIOD_UNITS.join('|')})\\b`, 'gi'), (m) => ({ kind: 'period', value: m[1].toLowerCase() }));
  take(new RegExp(`\\b(${Object.keys(PERIOD_ADVERBS).join('|')})\\b`, 'gi'), (m) => ({ kind: 'period', value: PERIOD_ADVERBS[m[1].toLowerCase()] }));

  // Any other figure: digits (with ordinal suffixes), then number words.
  take(/\d[\d,]*(?:\.\d+)*(?:st|nd|rd|th)?/g, (m) => {
    const bare = m[0].replace(/(?:st|nd|rd|th)$/, '');
    const parts = bare.split('.');
    if (parts.length > 2) return { kind: 'number', value: bare.replace(/,/g, '') }; // a version string, kept whole
    const v = canonicalFigure(bare);
    return v === null ? null : { kind: 'number', value: v };
  });
  take(new RegExp(`\\b(${Object.keys(NUMBER_WORDS).join('|')})\\b`, 'gi'), (m) => ({ kind: 'number', value: String(NUMBER_WORDS[m[1].toLowerCase()]) }));

  return out.sort((a, b) => a.index - b.index);
}

function normaliseUnit(u) {
  const w = u.toLowerCase();
  if (w === 'mo') return 'month';
  if (w === 'yr') return 'year';
  if (w === 'wk') return 'week';
  if (w === 'hr') return 'hour';
  return w;
}

/** The distinct claim tokens of `text`, sorted (what a fact sheet stores). */
function claimTokens(text) {
  return [...new Set(extractClaims(text).map((c) => c.token))].sort();
}

module.exports = {
  NUMBER_WORDS,
  extractClaims,
  claimTokens,
  canonicalFigure,
};
