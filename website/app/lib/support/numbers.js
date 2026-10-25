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

/** Units a figure can be OF. A figure followed by one carries it in its token. */
const UNITS = new Set([
  'module', 'check', 'day', 'hour', 'minute', 'second', 'week', 'month', 'year', 'scan', 'test',
  'repository', 'repo', 'seat', 'time', 'finding', 'issue', 'rule', 'tool', 'language', 'file',
  'page', 'request', 'call', 'message', 'attempt', 'member', 'user', 'project', 'customer', 'report',
]);

function singular(w) {
  const x = w.toLowerCase();
  if (x.length > 4 && x.endsWith('ies')) return `${x.slice(0, -3)}y`;
  if (x.length > 3 && x.endsWith('s') && !x.endsWith('ss')) return x.slice(0, -1);
  return x;
}

/** The unit word right after a figure ("90 modules", "seven (7) days", "90-day"), or null. */
function unitAfter(text, end) {
  const m = /^[\s().,\d]{0,12}?[-–]?\s*([A-Za-z]+)/.exec(text.slice(end, end + 40));
  if (!m) return null;
  const u = singular(m[1]);
  return UNITS.has(u) ? u : null;
}

const WORD_ALT = Object.keys(NUMBER_WORDS).join('|');
const WORD_SEQ = `(?:${WORD_ALT})(?:[\\s-]+(?:and[\\s-]+)?(?:${WORD_ALT}))*`;

/** "twenty-nine" → 29, "one hundred ninety-nine" → 199, "ten" → 10. */
function wordsToNumber(seq) {
  let total = 0;
  let current = 0;
  for (const w of seq.toLowerCase().split(/[\s-]+/).filter((x) => x && x !== 'and')) {
    const n = NUMBER_WORDS[w];
    if (n === undefined) continue;
    if (n === 100) current = (current || 1) * 100;
    else if (n >= 1000) { total += (current || 1) * n; current = 0; } else current += n;
  }
  return String(total + current);
}

// Currency that is not the US dollar every price is charged in. A figure in
// one of these is a claim no fact can back: it can only fail.
const OTHER_CURRENCY_WORDS = '(?:euros?|EUR|pounds?(?: sterling)?|GBP|yen|JPY|NZD|AUD|CAD|CHF|rupees?|INR|yuan|CNY|francs?)';
const USD_WORDS = '(?:USD|US dollars?|dollars?|bucks)';

/**
 * Normalise before reading: NFKC folds full-width and other compatibility
 * forms ("１９９" → "199") and the format characters (zero-width space,
 * joiners, bidi marks) are removed, so a figure split or disguised by them
 * reads as the figure it renders as. A digit that is still not ASCII after
 * that (Arabic-Indic, Devanagari, …) is a claim of its own that no fact
 * holds — it can only fail.
 */
function prepare(text) {
  return text.normalize('NFKC').replace(/\p{Cf}/gu, '');
}

/**
 * Every claim in `text`, in order of appearance, each `{ kind, value, token, raw }`.
 * Never throws; non-string input has no claims.
 *
 * Tokens: money:29 · money-other:EUR:10 · percent:10 · date:2026-05-18 ·
 * period:month · number:90 or number:90:module (a figure followed by a unit
 * word carries the unit) · unreadable:non-ascii-digit.
 *
 * @param {string} text
 * @returns {Array<{kind: string, value: string, token: string, raw: string, index: number}>}
 */
function extractClaims(text) {
  if (typeof text !== 'string' || !text) return [];
  let work = prepare(text);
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
      const claim = build(h.m, h.end);
      if (claim) out.push({ ...claim, token: `${claim.kind}:${claim.value}`, raw: h.m[0], index: h.index });
      work = consume(work, h.index, h.end);
    }
  };
  const withUnit = (value, end) => {
    const u = unitAfter(work, end);
    return { kind: 'number', value: u ? `${value}:${u}` : value };
  };

  // Formatting, not claims: list markers at the start of a line.
  work = work.replace(/^([ \t]*)(\d{1,2})([.)])[ \t]+/gm, (all) => ' '.repeat(all.length));
  for (const re of NON_QUANTITY_PHRASES) {
    work = work.replace(re, (all) => ' '.repeat(all.length));
  }

  take(/[^\P{Nd}0-9]+/gu, () => ({ kind: 'unreadable', value: 'non-ascii-digit' }));

  // Dates first — "2026-05-18" would otherwise read as three numbers.
  take(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m) => ({ kind: 'date', value: `${m[1]}-${m[2]}-${m[3]}` }));
  take(new RegExp(`\\b(${MONTH_RE})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'gi'), (m) => ({ kind: 'date', value: isoDate(m[3], monthIndex(m[1]), m[2]) }));
  take(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_RE})\\.?,?\\s+(\\d{4})\\b`, 'gi'), (m) => ({ kind: 'date', value: isoDate(m[3], monthIndex(m[2]), m[1]) }));

  // Number words naming money or a percentage: "twenty-nine dollars", "ten percent".
  take(new RegExp(`\\b(${WORD_SEQ})\\s*(${USD_WORDS}|${OTHER_CURRENCY_WORDS}|percent|per cent)\\b`, 'gi'), (m) => {
    const v = wordsToNumber(m[1]);
    const unit = m[2].toLowerCase();
    if (/^per\s?cent$/.test(unit)) return { kind: 'percent', value: v };
    if (new RegExp(`^${USD_WORDS}$`, 'i').test(m[2])) return { kind: 'money', value: v };
    return { kind: 'money-other', value: `${m[2].toUpperCase()}:${v}` };
  });

  // Money: US dollars by mark or word; any other currency by mark, code or word.
  take(/(?:\bUS\$|(?<![A-Za-z])\$|\bUSD\s*)\s?(\d[\d,]*(?:\.\d+)?)/g, (m) => {
    const v = canonicalFigure(m[1]);
    return v === null ? null : { kind: 'money', value: v };
  });
  take(new RegExp(`\\b(\\d[\\d,]*(?:\\.\\d+)?)\\s*${USD_WORDS}\\b`, 'gi'), (m) => {
    const v = canonicalFigure(m[1]);
    return v === null ? null : { kind: 'money', value: v };
  });
  take(/([A-Za-z]{0,3}\p{Sc})\s?(\d[\d,]*(?:\.\d+)?)|(\d[\d,]*(?:\.\d+)?)\s?(\p{Sc})/gu, (m) => {
    const v = canonicalFigure(m[2] || m[3]);
    return v === null ? null : { kind: 'money-other', value: `${(m[1] || m[4]).toUpperCase()}:${v}` };
  });
  take(new RegExp(`\\b(?:(\\d[\\d,]*(?:\\.\\d+)?)\\s*${OTHER_CURRENCY_WORDS}|${OTHER_CURRENCY_WORDS}\\s*(\\d[\\d,]*(?:\\.\\d+)?))\\b`, 'gi'), (m) => {
    const v = canonicalFigure(m[1] || m[2]);
    return v === null ? null : { kind: 'money-other', value: `CURRENCY:${v}` };
  });

  take(/\b(\d[\d,]*(?:\.\d+)?)\s*(?:%|percent\b|per cent\b)/gi, (m) => {
    const v = canonicalFigure(m[1]);
    return v === null ? null : { kind: 'percent', value: v };
  });

  // Recurrence: "$49/mo", "per month", "a year", "monthly".
  take(/\/\s*(mo|month|yr|year|wk|week|day|hr|hour)\b/gi, (m) => ({ kind: 'period', value: normaliseUnit(m[1]) }));
  take(new RegExp(`\\b(?:per|a|an|each|every)\\s+(${PERIOD_UNITS.join('|')})\\b`, 'gi'), (m) => ({ kind: 'period', value: m[1].toLowerCase() }));
  take(new RegExp(`\\b(${Object.keys(PERIOD_ADVERBS).join('|')})\\b`, 'gi'), (m) => ({ kind: 'period', value: PERIOD_ADVERBS[m[1].toLowerCase()] }));

  // Any other figure: digits (with ordinal suffixes), then number words,
  // each carrying the unit word that follows it.
  take(/\d[\d,]*(?:\.\d+)*(?:st|nd|rd|th)?/g, (m, end) => {
    const bare = m[0].replace(/(?:st|nd|rd|th)$/, '');
    const parts = bare.split('.');
    if (parts.length > 2) return { kind: 'number', value: bare.replace(/,/g, '') }; // a version string, kept whole
    const v = canonicalFigure(bare);
    return v === null ? null : withUnit(v, end);
  });
  take(new RegExp(`\\b(${WORD_SEQ})\\b`, 'gi'), (m, end) => withUnit(wordsToNumber(m[1]), end));

  return out.sort((a, b) => a.index - b.index);
}

/**
 * May a claim in an answer stand on these fact tokens? Exact token, or —
 * for a figure — the same number where either side states no unit. A
 * figure whose fact states a DIFFERENT unit is not the same claim
 * ("90 modules" against "30/60/90-day").
 */
function claimAllowed(token, allowed) {
  if (allowed.has(token)) return true;
  const m = /^number:([^:]+)(?::([a-z]+))?$/.exec(token);
  if (!m) return false;
  const [, n, unit] = m;
  if (unit) return allowed.has(`number:${n}`);
  for (const t of allowed) if (t === `number:${n}` || t.startsWith(`number:${n}:`)) return true;
  return false;
}

/** The text a check reads: the same normalisation the extractor applies. */
function normalisedText(text) {
  return typeof text === 'string' ? prepare(text) : '';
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

/**
 * The claims a FACT makes — its title and its text, read together. One
 * definition for every kind of fact: generated (scripts/generate-support-
 * facts.js), runtime (facts.js) and own-account facts.
 */
function factClaims(fact) {
  return claimTokens(`${fact.title}. ${fact.text}`);
}

module.exports = {
  NUMBER_WORDS,
  extractClaims,
  claimTokens,
  factClaims,
  claimAllowed,
  normalisedText,
  wordsToNumber,
  canonicalFigure,
};
