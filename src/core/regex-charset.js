'use strict';
/**
 * The alphabet of the redos analysis's character sets (src/core/regex-ast.js): one mask entry per ASCII code, and four
 * entries for code points of 128 and above, one per category the engines' \d \s \w tell apart (NW, NS, ND, NP below;
 * review d81e77ef, B1). A set's entry for a category is 1 when the set holds SOME member of it, so two sets that share an
 * entry may share a character (an over-approximation: it can add a finding, never hide one), and a negated set keeps a
 * category unless the set held EVERY member of it (`full`).
 */

const NW = 128; // a letter or a number that is not a decimal digit (\p{L}, \p{Nl}, \p{No}): word in Python
const NS = 129; // white space in JS and in Python (U+00A0, U+1680, U+2000..U+200A, U+2028, U+3000, ...)
const ND = 130; // a decimal digit (\p{Nd}): Python's \d and \w take it
const NP = 131; // anything else (punctuation, symbols, marks, controls): never word, never space
const NEL = 132; // U+0085: white space in Python, not in JS
const BOM = 133; // U+FEFF: white space in JS, not in Python
const NON_ASCII = [NW, NS, ND, NP, NEL, BOM];
const SIZE = 134;

const mask = (fn) => { const m = new Uint8Array(SIZE); for (let c = 0; c < SIZE; c += 1) m[c] = fn(c) ? 1 : 0; return m; };
const EMPTY = new Uint8Array(SIZE);
const isDigit = (c) => c >= 48 && c <= 57;
const isWord = (c) => isDigit(c) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isSpace = (c) => c === 32 || (c >= 9 && c <= 13);
const CLASS_ESC = { d: isDigit, w: isWord, s: isSpace };

const SPACE_RE = /^\s$/u;
const DIGIT_RE = /^\p{Nd}$/u;
const WORD_RE = /^[\p{L}\p{N}]$/u;
/** The category of one code point of 128 or above; a lone surrogate (half of a pair read unit by unit) may be any. */
function category(code) {
  const ch = String.fromCodePoint(code);
  if (code === 0x85) return NEL;
  if (code === 0xFEFF) return BOM;
  if (SPACE_RE.test(ch)) return NS;
  if (DIGIT_RE.test(ch)) return ND;
  return WORD_RE.test(ch) ? NW : NP;
}

/** The mask of one code point: its own entry below 128, its category from 128 up. */
function codeMask(code) {
  if (code < 128) return mask((x) => x === code);
  if (code >= 0xD800 && code <= 0xDFFF) return mask((x) => x >= 128);
  const k = category(code);
  return mask((x) => x === k);
}

// Code points of the two small categories, found once, so a wide range can be asked whether it holds one.
let small = null;
function smallCategories() {
  if (small) return small;
  small = { [NS]: [], [ND]: [] };
  for (let c = 128; c <= 0x1FFFF; c += 1) {
    if (c >= 0xD800 && c <= 0xDFFF) continue;
    const k = category(c);
    if (k === NS || k === ND) small[k].push(c);
  }
  return small;
}
const RANGE_SCAN = 1024;

/** Add the range lo..hi to mask `m`; categories it holds every member of go into `full`. */
function addRange(m, lo, hi, full) {
  for (let c = lo; c <= hi && c < 128; c += 1) m[c] = 1;
  if (hi < 128 || hi < lo) return;
  const from = Math.max(lo, 128);
  if (lo <= 128 && hi >= 0xFFFF) { for (const k of NON_ASCII) { m[k] = 1; full.add(k); } return; }
  if (hi - from <= RANGE_SCAN) {
    for (let c = from; c <= hi; c += 1) {
      if (c >= 0xD800 && c <= 0xDFFF) for (const k of NON_ASCII) m[k] = 1;
      else m[category(c)] = 1;
    }
    return;
  }
  const lists = smallCategories();
  for (const k of [NS, ND]) if (hi > 0x1FFFF || lists[k].some((c) => c >= from && c <= hi)) m[k] = 1;
  m[NW] = 1; m[NP] = 1;
  if (from <= 0x85 && hi >= 0x85) m[NEL] = 1;
  if (from <= 0xFEFF && hi >= 0xFEFF) m[BOM] = 1;
}

/**
 * \d \s \w and their negations as the engine reads them (review d81e77ef, B1). `d`: { python, asciiOnly, fold, unicode }.
 * JS \s holds non-ASCII spaces; Python's str \d \s \w are Unicode-aware (\s also \x1c-\x1f) unless (?a); JS \w under /iu
 * takes U+017F and U+212A. Returns the mask and the categories it holds every member of.
 */
function classEscape(e, d) {
  const k = e.toLowerCase();
  const uni = d.python && !d.asciiOnly;
  const ascii = d.python && !uni;
  const wide = { d: uni ? [ND] : [], s: ascii ? [] : (uni ? [NS, NEL] : [NS, BOM]), w: uni ? [NW, ND] : (d.fold && d.unicode ? [NW] : []) }[k];
  const whole = k === 'w' && !uni ? [] : wide; // JS \w under /iu holds two letters of NW, not all of them
  const base = (x) => CLASS_ESC[k](x) || (k === 's' && uni && x >= 28 && x <= 31);
  if (e === k) return { m: mask((x) => (x >= 128 ? wide.includes(x) : base(x))), full: whole };
  return { m: mask((x) => (x >= 128 ? !whole.includes(x) : !base(x))), full: NON_ASCII.filter((x) => !wide.includes(x)) };
}

// The ASCII members of the \p{..} properties written most often, and the non-ASCII categories each can reach. A
// property not named here reaches every category and claims no ASCII character.
const isUpper = (c) => c >= 65 && c <= 90;
const isLower = (c) => c >= 97 && c <= 122;
const isLetter = (c) => isUpper(c) || isLower(c);
const isPunct = (c) => '!"#%&\'()*,-./:;?@[\\]_{}'.includes(String.fromCharCode(c));
const LETTER = { ascii: isLetter, wide: [NW] };
const PROPERTIES = {
  L: LETTER, Letter: LETTER, Alphabetic: { ascii: isLetter, wide: [NW, NP] }, Alpha: { ascii: isLetter, wide: [NW, NP] },
  LC: LETTER, 'L&': LETTER, Cased_Letter: LETTER, Latin: LETTER, Latn: LETTER,
  Lu: { ascii: isUpper, wide: [NW] }, Uppercase_Letter: { ascii: isUpper, wide: [NW] }, Uppercase: { ascii: isUpper, wide: [NW, NP] },
  Upper: { ascii: isUpper, wide: [NW, NP] }, Ll: { ascii: isLower, wide: [NW] }, Lowercase_Letter: { ascii: isLower, wide: [NW] },
  Lowercase: { ascii: isLower, wide: [NW, NP] }, Lower: { ascii: isLower, wide: [NW, NP] },
  N: { ascii: isDigit, wide: [NW, ND] }, Number: { ascii: isDigit, wide: [NW, ND] },
  Nd: { ascii: isDigit, wide: [ND] }, Decimal_Number: { ascii: isDigit, wide: [ND] }, digit: { ascii: isDigit, wide: [ND] },
  White_Space: { ascii: isSpace, wide: [NS, NEL] }, space: { ascii: isSpace, wide: [NS, NEL] },
  Z: { ascii: (c) => c === 32, wide: [NS] }, Zs: { ascii: (c) => c === 32, wide: [NS] }, Space_Separator: { ascii: (c) => c === 32, wide: [NS] },
  ASCII: { ascii: () => true, wide: [] }, Any: { ascii: () => true, wide: NON_ASCII },
  P: { ascii: isPunct, wide: [NP] }, Punctuation: { ascii: isPunct, wide: [NP] },
};
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** The mask of `\p{name}` (or `\P{name}` when `negated`): a negated property reaches every category. */
function propertyMask(name, negated) {
  const p = name !== null && hasOwn(PROPERTIES, name) ? PROPERTIES[name] : null;
  if (p === null) return mask((x) => x >= 128 || negated);
  return mask((x) => (x >= 128 ? negated || p.wide.includes(x) : negated !== p.ascii(x)));
}

module.exports = {
  SIZE, NW, NS, ND, NP, NEL, BOM, NON_ASCII, EMPTY, mask, codeMask, addRange, classEscape, propertyMask, isWord, CLASS_ESC,
};
