'use strict';
/**
 * Regex source -> small AST for the redos ambiguity analysis (src/core/regex-ambiguity.js).
 * Escapes, classes, groups, captures, backreferences, lookarounds, quantifiers and inline flags (`(?i)`, `(?x)`,
 * `(?#..)`, `(?i:..)`, `(?-i:..)`); character sets are SIZE-entry membership masks: one entry per ASCII code and one,
 * OTHER, for "some code point of 128 or above" (a class naming any such code point, or a \p{..} property, holds it).
 * Depth-bounded: a pattern nested deeper than MAX_DEPTH throws TooComplex (the caller reports it as not checked).
 * Backreferences take the set of the group they name.
 */

const INF = Infinity;
const MAX_DEPTH = 120;
const MAX_LENGTH = 4000;
const MAX_ALTERNATIVES = 64;

const OTHER = 128;
const SIZE = 129;
const mask = (fn) => { const m = new Uint8Array(SIZE); for (let c = 0; c < SIZE; c += 1) m[c] = fn(c) ? 1 : 0; return m; };
/** The mask of one code point: its own entry below 128, OTHER from 128 up. */
const codeMask = (code) => mask((x) => x === (code >= 128 ? OTHER : code));
const isDigit = (c) => c >= 48 && c <= 57;
const isWord = (c) => isDigit(c) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isSpace = (c) => c === 32 || (c >= 9 && c <= 13);
const CLASS_ESC = {
  d: isDigit, w: isWord, s: isSpace,
  D: (c) => !isDigit(c), W: (c) => !isWord(c), S: (c) => !isSpace(c),
};
const CTRL = { n: 10, r: 13, t: 9, f: 12, v: 11, '0': 0 };
const EMPTY = new Uint8Array(SIZE);
// The ASCII members of the \p{..} properties written most often; each property also holds OTHER. A property not
// named here holds OTHER only: it can share a non-ASCII character with another set, never claim an ASCII one.
const isUpper = (c) => c >= 65 && c <= 90;
const isLower = (c) => c >= 97 && c <= 122;
const isLetter = (c) => isUpper(c) || isLower(c);
const isPunct = (c) => '!"#%&\'()*,-./:;?@[\\]_{}'.includes(String.fromCharCode(c));
const PROPERTY_ASCII = {
  L: isLetter, Letter: isLetter, Alphabetic: isLetter, Alpha: isLetter, LC: isLetter, 'L&': isLetter, Cased_Letter: isLetter,
  Latin: isLetter, Latn: isLetter, Lu: isUpper, Uppercase_Letter: isUpper, Uppercase: isUpper, Upper: isUpper,
  Ll: isLower, Lowercase_Letter: isLower, Lowercase: isLower, Lower: isLower,
  N: isDigit, Number: isDigit, Nd: isDigit, Decimal_Number: isDigit, digit: isDigit,
  White_Space: isSpace, space: isSpace, Z: (c) => c === 32, Zs: (c) => c === 32, Space_Separator: (c) => c === 32,
  ASCII: () => true, Any: () => true,
  P: isPunct, Punctuation: isPunct,
};
const NOOP = { t: 'noop' };
// Stands for pattern text not known at scan time (`'^(\\w+)+' + END`, a template substitution): read as an unmodelled
// guard, so a finding it could hide or cause is uncertain, never clean (src/modules/redos.js).
const UNKNOWN_TEXT = '\uE000';

class TooComplex extends Error {}

/** Capture groups in a pattern source (escapes and classes skipped): decides whether `\N` is a back-reference (Annex B). */
function countCaptures(src) {
  let n = 0;
  let inClass = false;
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (c === '\\') { i += 1; continue; }
    if (inClass) { if (c === ']') inClass = false; continue; }
    if (c === '[') inClass = true;
    else if (c === '(' && (src[i + 1] !== '?' || (src[i + 2] === '<' && src[i + 3] !== '=' && src[i + 3] !== '!') || (src[i + 2] === 'P' && src[i + 3] === '<'))) n += 1;
  }
  return n;
}

// ---- a counted work budget (steps, never a clock: the same pattern costs the same on every machine) ----
// Every loop that can multiply (the continuation matcher, the probes, the walk over nodes, the pairwise branch
// comparisons) charges the meter; when the limit is passed the analysis throws BudgetExceeded and the pattern is
// reported NOT CHECKED. Single-threaded and synchronous, so one module-level meter is enough.
class BudgetExceeded extends Error {}
const meter = { steps: 0, limit: Infinity };
function startMeter(limit) { meter.steps = 0; meter.limit = limit; }
function charge(n = 1) { meter.steps += n; if (meter.steps > meter.limit) throw new BudgetExceeded('analysis budget'); }
const stepsUsed = () => meter.steps;
const meterExhausted = () => meter.steps > meter.limit;

/**
 * Run `fn` with at most `slice` more steps (never past the meter's own limit). Returns { ok: true, value }, or
 * { ok: false, exhausted } where `exhausted` says the WHOLE meter ran out (not only this slice), so the caller
 * keeps what it had already established and decides what to do about the part that was not analysed.
 */
function sliced(slice, fn) {
  const outer = meter.limit;
  meter.limit = Math.min(outer, meter.steps + slice);
  try { return { ok: true, value: fn() }; } catch (e) {
    if (!(e instanceof BudgetExceeded)) throw e;
    return { ok: false, exhausted: meter.steps > outer };
  } finally { meter.limit = outer; }
}

class Parser {
  constructor(src, flags = '') {
    this.fold = flags.includes('i'); // ASCII case folding
    this.dotAll = flags.includes('s');
    this.unicode = flags.includes('u') || flags.includes('v');
    this.groupCount = countCaptures(src);
    this.multiline = flags.includes('m');
    this.verbose = false; // Python (?x): whitespace and # comments in the pattern are not part of it
    this.s = src; this.i = 0; this.depth = 0;
    this.caps = [null]; // capture groups by index (1-based)
    this.names = new Map();
  }

  parse() {
    const alts = this.alternation();
    if (this.i !== this.s.length) throw new Error('trailing');
    return alts;
  }

  alternation() {
    const alts = [this.sequence()];
    while (this.s[this.i] === '|') { this.i += 1; alts.push(this.sequence()); }
    return alts;
  }

  sequence() {
    const seq = [];
    for (;;) {
      this.skipVerbose();
      if (this.i >= this.s.length || this.s[this.i] === '|' || this.s[this.i] === ')') break;
      const atom = this.atom();
      if (atom !== NOOP) seq.push(this.quantified(atom)); // an inline flag group or a comment matches nothing
    }
    return foldLookaheads(seq);
  }

  /** Under (?x) whitespace and a # comment up to the line break are skipped (inside a class they are literal). */
  skipVerbose() {
    while (this.verbose && this.i < this.s.length) {
      const c = this.s[this.i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v') this.i += 1;
      else if (c === '#') { const nl = this.s.indexOf('\n', this.i); this.i = nl === -1 ? this.s.length : nl + 1; } else break;
    }
  }

  /** Inline flags (`imsx`) turned on (`on`) and off (`off`); returns the previous state for a scoped group to restore. */
  applyFlags(on, off) {
    const before = { fold: this.fold, dotAll: this.dotAll, multiline: this.multiline, verbose: this.verbose };
    const set = (letters, v) => {
      if (letters.includes('i')) this.fold = v;
      if (letters.includes('s')) this.dotAll = v;
      if (letters.includes('m')) this.multiline = v;
      if (letters.includes('x')) this.verbose = v;
    };
    set(on, true);
    set(off, false);
    return before;
  }

  quantified(atom) {
    this.skipVerbose();
    const q = this.quantifier();
    if (!q) return atom;
    if (atom.t === 'empty' || atom.t === 'look') return atom;
    if (this.s[this.i] === '?') this.i += 1;
    else if (this.s[this.i] === '+') { this.i += 1; q.max = q.min; }
    return { t: 'q', node: atom, min: q.min, max: q.max };
  }

  quantifier() {
    const c = this.s[this.i];
    if (c === '*') { this.i += 1; return { min: 0, max: INF }; }
    if (c === '+') { this.i += 1; return { min: 1, max: INF }; }
    if (c === '?') { this.i += 1; return { min: 0, max: 1 }; }
    if (c !== '{') return null;
    const m = /^\{(\d+)(,(\d*))?\}/.exec(this.s.slice(this.i, this.i + 24));
    if (!m) return null;
    this.i += m[0].length;
    const min = Number(m[1]);
    if (m[2] === undefined) return { min, max: min };
    return { min, max: m[3] === '' ? INF : Number(m[3]) };
  }

  atom() {
    const c = this.s[this.i];
    this.i += 1;
    if (c === '(') return this.group();
    if (c === '[') return this.charClass();
    if (c === '\\') return this.escape(false);
    if (c === '.') return { t: 'set', m: mask((x) => this.dotAll || (x !== 10 && x !== 13)) };
    if (c === '^') return { t: 'empty', k: this.multiline ? 'mstart' : 'start' };
    if (c === '$') return { t: 'empty', k: this.multiline ? 'mend' : 'end' };
    if (c === UNKNOWN_TEXT) return { t: 'empty', guard: true };
    return { t: 'set', lit: true, m: this.folded(codeMask(c.charCodeAt(0))) };
  }

  group() {
    let kind = 'cap';
    let name = null;
    let restore = null;
    const head = this.s.slice(this.i, this.i + 40);
    // `(?#..)` is a comment; `(?P=name)` a back-reference; `(?aiLmsux)` flags from here on; `(?i-s:..)` flags in a group
    if (head.startsWith('?#')) { const end = this.s.indexOf(')', this.i); if (end === -1) throw new Error('unclosed'); this.i = end + 1; return NOOP; }
    const pyRef = /^\?P=([A-Za-z_]\w*)\)/.exec(head);
    if (pyRef) { this.i += pyRef[0].length; return this.backref(pyRef[1]); }
    const fl = /^\?([aiLmsux]*)(?:-([imsx]*))?([:)])/.exec(head);
    if (fl && (fl[1] !== '' || fl[2] !== undefined)) {
      this.i += fl[0].length;
      const before = this.applyFlags(fl[1], fl[2] || '');
      if (fl[3] === ')') return NOOP;
      restore = before;
      kind = 'non';
    } else if (this.s[this.i] === '?') {
      const m = /^\?(:|=|!|<=|<!|P?<([A-Za-z_]\w*)>)/.exec(head);
      if (!m) throw new Error('group');
      this.i += m[0].length;
      if (m[1] === ':') kind = 'non';
      else if (m[1] === '=' || m[1] === '!') kind = m[1] === '!' ? 'neg' : 'pos';
      else if (m[1] === '<=' || m[1] === '<!') kind = 'behind';
      else name = m[2];
    }
    this.depth += 1;
    if (this.depth > MAX_DEPTH) throw new TooComplex('depth');
    const index = kind === 'cap' ? this.caps.length : 0;
    if (index) this.caps.push(null);
    const alts = this.alternation();
    this.depth -= 1;
    if (this.s[this.i] !== ')') throw new Error('unclosed');
    this.i += 1;
    if (restore) Object.assign(this, restore);
    if (kind === 'pos' || kind === 'neg') return { t: 'look', neg: kind === 'neg', alts };
    // a lookbehind over single characters tests the character before the position (review 290f019c, B2); others stay a guard
    if (kind === 'behind') return lookbehindNode(alts, head.startsWith('?<!'));
    return this.finishGroup(alts, index, name);
  }

  finishGroup(alts, index, name) {
    // The engine rewrites a disjunction of single LITERAL characters (`f|g|f`, `a|a|b|b`) into one character class, so
    // such a group is a set and cannot multiply (measured: fast). It does NOT merge identical alternatives that stand
    // alone (`f|f`, `f|f|f`: exponential), classes (`[ab]|a`, `\w|\d`: exponential), nor a class that overlaps a
    // literal. Model (measured, see tests/helpers/redos-corpus-table.js): when at least two DISTINCT literals are
    // present, repeated literals are one alternative; a group whose remaining alternatives share no character is a
    // set; otherwise it stays a group (flagged `single`) and the alternatives are compared by overlap.
    let list = alts;
    const single = list.every((seq) => seq.length === 1 && seq[0].t === 'set');
    if (single) {
      const keys = new Set(list.filter((seq) => seq[0].lit).map((seq) => seq[0].m.join('')));
      if (keys.size >= 2 || (keys.size === 1 && list.length > 1 && list.some((seq) => !seq[0].lit))) {
        const seen = new Set();
        list = list.filter((seq) => !seq[0].lit || (!seen.has(seq[0].m.join('')) && seen.add(seq[0].m.join(''))));
      }
    }
    const capturing = index > 0 || name !== null;
    const disjoint = single && list.length > 0 && (() => {
      const seen = new Uint8Array(SIZE);
      for (const seq of list) for (let c = 0; c < SIZE; c += 1) if (seq[0].m[c]) { if (seen[c]) return false; seen[c] = 1; }
      return true;
    })();
    const literalOnly = single && list.every((seq) => seq[0].lit);
    const node = disjoint && !capturing
      ? { t: 'set', ...(literalOnly && list.length === 1 ? { lit: true } : {}), m: mask((c) => list.some((seq) => seq[0].m[c])) }
      : { t: 'group', alts: list, single };
    if (index) this.caps[index] = node;
    if (name) this.names.set(name, node);
    return node;
  }

  /** Under the i flag a letter's mask also holds its other case (ASCII). */
  folded(m) {
    if (!this.fold) return m;
    const out = Uint8Array.from(m);
    for (let c = 65; c <= 90; c += 1) if (m[c] || m[c + 32]) { out[c] = 1; out[c + 32] = 1; }
    return out;
  }

  backref(ref) {
    return { t: 'bref', ref, parser: this };
  }

  escape(inClass) {
    const c = this.s[this.i];
    this.i += 1;
    if (c === undefined) throw new Error('dangling');
    if (CLASS_ESC[c]) return { t: 'set', m: mask(CLASS_ESC[c]) };
    if (!inClass && /[bBAZGz]/.test(c)) return { t: 'empty', k: { b: 'wordb', B: 'nwordb', A: 'start', Z: 'end', z: 'end' }[c] || 'other' };
    if (!inClass && /[1-9]/.test(c)) {
      const m = /^\d*/.exec(this.s.slice(this.i, this.i + 3));
      const n = Number(c + m[0]);
      if (n <= this.groupCount) { this.i += m[0].length; return this.backref(n); }
      // Annex B: with fewer groups than that, `\N` is a legacy octal escape (`\101` is `A`), `\8` and `\9` are the digits;
      // in u/v mode it is a syntax error (the pattern cannot be analysed: NOT CHECKED).
      if (this.unicode) throw new TooComplex('syntax');
      return { t: 'set', lit: true, m: this.folded(codeMask(this.legacyOctal(c))) };
    }
    if (!inClass && c === 'k') {
      const m = /^<(\w+)>/.exec(this.s.slice(this.i, this.i + 40));
      if (!m) return { t: 'set', m: mask((x) => x === 107) };
      this.i += m[0].length;
      return this.backref(m[1]);
    }
    if (c === 'p' || c === 'P') return { t: 'set', m: this.property(c === 'P') };
    // once: it consumes the digits of \xHH / \uHHHH / \u{...} / \cX
    return { t: 'set', lit: true, m: this.folded(codeMask(this.escapeCode(c))) };
  }

  /** `\p{Name}` / `\p{Key=Name}` / `\P{..}`: the ASCII members of a known property, and OTHER (see PROPERTY_ASCII). */
  property(negated) {
    const m = /^\{(?:[A-Za-z_]+=)?([^}]*)\}/.exec(this.s.slice(this.i, this.i + 60));
    if (m) this.i += m[0].length;
    const ascii = m && Object.prototype.hasOwnProperty.call(PROPERTY_ASCII, m[1]) ? PROPERTY_ASCII[m[1]] : null;
    return this.folded(mask((x) => x === OTHER || (ascii !== null && (negated ? !ascii(x) : ascii(x)))));
  }

  /** Legacy octal escape starting at digit `first` (already consumed): up to 3 digits, value <= 0o377. */
  legacyOctal(first) {
    if (first === '8' || first === '9') return first.charCodeAt(0);
    let value = Number(first);
    const max = Number(first) <= 3 ? 2 : 1; // further digits allowed
    for (let k = 0; k < max && /[0-7]/.test(this.s[this.i] || ''); k += 1) { value = value * 8 + Number(this.s[this.i]); this.i += 1; }
    return value;
  }

  escapeCode(c) {
    if (c === '0' && !this.unicode && /[0-7]/.test(this.s[this.i] || '')) return this.legacyOctal(c);
    if (/[1-7]/.test(c) && !this.unicode) return this.legacyOctal(c); // inside a class
    if (c in CTRL) return CTRL[c];
    const rest = this.s.slice(this.i, this.i + 12);
    if (c === 'u' && this.unicode) {
      const braced = /^\{([0-9a-fA-F]{1,6})\}/.exec(rest);
      if (braced) { this.i += braced[0].length; return parseInt(braced[1], 16); }
    }
    if (c === 'c') {
      const ctl = /^[A-Za-z]/.exec(rest);
      if (ctl) { this.i += 1; return ctl[0].charCodeAt(0) % 32; }
    }
    const hex = c === 'x' ? /^[0-9a-fA-F]{2}/.exec(rest) : c === 'u' ? /^[0-9a-fA-F]{4}/.exec(rest) : null;
    if (hex) { this.i += hex[0].length; return parseInt(hex[0], 16); }
    return c.charCodeAt(0);
  }

  charClass() {
    const neg = this.s[this.i] === '^';
    if (neg) this.i += 1;
    const m = new Uint8Array(SIZE);
    // OTHER stands for many code points: a negated class keeps it unless the class named every one of them
    this.allOther = false;
    let first = true;
    while (this.i < this.s.length && (this.s[this.i] !== ']' || first)) {
      first = false;
      this.classItem(m);
    }
    if (this.s[this.i] !== ']') throw new Error('class');
    this.i += 1;
    const folded = this.folded(m);
    return { t: 'set', m: neg ? mask((x) => (x === OTHER ? !this.allOther : !folded[x])) : folded };
  }

  classItem(m) {
    const lo = this.classChar();
    const addSet = (set) => { for (let c = 0; c < SIZE; c += 1) if (set[c]) m[c] = 1; };
    if (lo.set) { addSet(lo.set); return; }
    if (this.s[this.i] === '-' && this.s[this.i + 1] !== ']' && this.i + 1 < this.s.length) {
      this.i += 1;
      const hi = this.classChar();
      if (hi.set) { addSet(codeMask(lo.code)); m[45] = 1; addSet(hi.set); return; }
      for (let c = lo.code; c <= hi.code && c < 128; c += 1) m[c] = 1;
      if (hi.code >= 128 && hi.code >= lo.code) m[OTHER] = 1;
      if (lo.code <= 128 && hi.code >= 0xFFFF) this.allOther = true;
      return;
    }
    addSet(codeMask(lo.code));
  }

  classChar() {
    const c = this.s[this.i];
    this.i += 1;
    if (c !== '\\') return { code: c.charCodeAt(0) };
    const e = this.s[this.i];
    if (e === 'b') { this.i += 1; return { code: 8 }; }
    if (CLASS_ESC[e]) { this.i += 1; if (e === 'S' || e === 'W' || e === 'D') this.allOther = true; return { set: mask(CLASS_ESC[e]) }; }
    if (e === 'p' || e === 'P') { this.i += 1; return { set: this.property(e === 'P') }; }
    this.i += 1;
    return { code: this.escapeCode(e) };
  }
}

/**
 * A lookahead over single characters, as { neg, m, partial }; null when none of it can be modelled.
 * A negative lookahead that is only PARTLY modelled (`(?!\\2|\\\\)`: a backreference and a backslash)
 * still excludes the characters it does name; the rest stays a guard.
 */
function singleSetOf(node) {
  if (node.t === 'set') return node.m;
  const target = node.t === 'bref' ? refTarget(node) : node;
  if (target && target.t === 'group' && target.single) return mask((c) => target.alts.some((seq) => seq[0].m[c]));
  if (target && target.t === 'set') return target.m;
  return null;
}

function lookbehindNode(alts, neg) {
  const masks = alts.map((seq) => (seq.length === 1 ? singleSetOf(seq[0]) : null));
  if (masks.length === 0 || masks.some((m) => m === null)) return { t: 'empty', guard: true };
  return { t: 'empty', k: 'behind', neg, m: mask((c) => masks.some((m) => m[c])) };
}

function lookaheadMask(look) {
  const masks = look.alts.map((seq) => (seq.length === 1 ? singleSetOf(seq[0]) : null)).filter(Boolean);
  const whole = masks.length === look.alts.length;
  if (!whole && !(look.neg && masks.length > 0)) return null;
  return { neg: look.neg, m: mask((c) => masks.some((m) => m[c])), partial: !whole };
}

/** `(?!['\\]).` narrows the `.` it guards; a lookahead that cannot be fully modelled leaves a guard marker. */
function foldLookaheads(seq) {
  for (let j = 0; j < seq.length; j += 1) {
    const n = seq[j];
    if (n.t !== 'look') continue;
    const lm = lookaheadMask(n);
    const next = seq[j + 1];
    const target = next && (next.t === 'set' ? next : next.t === 'q' && next.node.t === 'set' ? next.node : null);
    if (lm && target) {
      const narrowed = { t: 'set', m: mask((c) => target.m[c] && (lm.neg ? !lm.m[c] : lm.m[c])) };
      seq[j + 1] = next.t === 'set' ? narrowed : { ...next, node: narrowed };
      if (lm.partial) seq[j] = { t: 'empty', guard: true };
      else { seq.splice(j, 1); j -= 1; }
    } else if (!modelable(n.alts)) {
      seq[j] = { t: 'empty', guard: true };
    }
  }
  return seq;
}

/** Can the continuation matcher evaluate these alternatives (no unresolved backreference, no guard)? */
function modelable(alts) {
  return alts.every((seq) => seq.every((n) => {
    if (n.t === 'bref') return singleSetOf(n) !== null;
    if (n.t === 'empty') return n.guard !== true;
    if (n.t === 'q') return modelable([[n.node]]);
    if (n.t === 'group' || n.t === 'look') return modelable(n.alts);
    return true;
  }));
}

const overlap = (a, b) => { for (let c = 0; c < SIZE; c += 1) if (a[c] && b[c]) return true; return false; };
const union = (a, b) => mask((c) => a[c] || b[c]);

function refTarget(n) {
  const p = n.parser;
  const t = typeof n.ref === 'number' ? p.caps[n.ref] : p.names.get(n.ref);
  return t && !t._busy ? t : null;
}

function nullable(n) {
  if (n._n !== undefined) return n._n;
  let r;
  if (n.t === 'empty' || n.t === 'look') r = true;
  else if (n.t === 'set') r = false;
  else if (n.t === 'q') r = n.min === 0 || nullable(n.node);
  else if (n.t === 'bref') { const t = refTarget(n); r = !t || nullable(t); }
  else r = n.alts.some((seq) => seq.every(nullable));
  n._n = r;
  return r;
}

function firstOfSeq(seq) {
  let m = EMPTY;
  for (const n of seq) { m = union(m, firstSet(n)); if (!nullable(n)) break; }
  return m;
}

function firstSet(n) {
  if (n._f) return n._f;
  let r;
  if (n.t === 'empty' || n.t === 'look') r = EMPTY;
  else if (n.t === 'set') r = n.m;
  else if (n.t === 'q') r = firstSet(n.node);
  else if (n.t === 'bref') {
    const t = refTarget(n);
    if (t) { t._busy = true; r = firstSet(t); t._busy = false; } else r = EMPTY;
  } else r = n.alts.reduce((m, seq) => union(m, firstOfSeq(seq)), EMPTY);
  n._f = r;
  return r;
}


module.exports = {
  INF, MAX_DEPTH, MAX_LENGTH, MAX_ALTERNATIVES, EMPTY, SIZE, OTHER, UNKNOWN_TEXT, TooComplex, BudgetExceeded, startMeter, charge, stepsUsed, meterExhausted, sliced, Parser,
  mask, isWord, overlap, union, refTarget, singleSetOf, nullable, firstSet, firstOfSeq,
};
