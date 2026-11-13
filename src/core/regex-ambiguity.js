'use strict';
/**
 * Regex ambiguity analysis for the redos module.
 *
 * Parses a regex SOURCE into a small AST (escapes, classes, groups,
 * lookarounds, quantifiers) and answers two questions without executing the
 * pattern:
 *
 *   nestedQuantifier(src)       an unbounded repeat of a body that itself
 *                               holds an unbounded repeat whose characters
 *                               can be split between iterations two ways
 *                               (`(a+)+`, `(\w+\s?)*`, `(x+x+)+y`).
 *   overlappingAlternation(src) an unbounded repeat of a group whose branches
 *                               can match the same prefix (`(a|a)*`,
 *                               `(a|ab)*`, `(\d|\d+)*`).
 *
 * Character sets are 128-entry membership masks; two atoms overlap when some
 * ASCII code is in both. Anything unparseable returns false (not claimed).
 * Tokens, not substrings: a quantifier is a parsed node, never a text match.
 */

const INF = Infinity;
const mask = (fn) => { const m = new Uint8Array(128); for (let c = 0; c < 128; c += 1) m[c] = fn(c) ? 1 : 0; return m; };
const isDigit = (c) => c >= 48 && c <= 57;
const isWord = (c) => isDigit(c) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isSpace = (c) => c === 32 || (c >= 9 && c <= 13);
const CLASS_ESC = {
  d: isDigit, w: isWord, s: isSpace,
  D: (c) => !isDigit(c), W: (c) => !isWord(c), S: (c) => !isSpace(c),
};
const CTRL = { n: 10, r: 13, t: 9, f: 12, v: 11, '0': 0 };

class Parser {
  constructor(src) { this.s = src; this.i = 0; }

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
    while (this.i < this.s.length && this.s[this.i] !== '|' && this.s[this.i] !== ')') {
      const atom = this.atom();
      seq.push(this.quantified(atom));
    }
    return seq;
  }

  quantified(atom) {
    const q = this.quantifier();
    if (!q) return atom;
    if (atom.t === 'empty') return atom;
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
    const m = /^\{(\d+)(,(\d*))?\}/.exec(this.s.slice(this.i));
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
    if (c === '.') return { t: 'set', m: mask((x) => x !== 10 && x !== 13) };
    if (c === '^' || c === '$') return { t: 'empty' };
    return { t: 'set', m: mask((x) => x === c.charCodeAt(0)) };
  }

  group() {
    let assertion = false;
    if (this.s[this.i] === '?') {
      const m = /^\?(?::|=|!|<=|<!|P?<[A-Za-z_]\w*>|P=\w+\))/.exec(this.s.slice(this.i));
      if (!m) throw new Error('group');
      this.i += m[0].length;
      assertion = /^\?(=|!|<=|<!)$/.test(m[0]);
    }
    const alts = this.alternation();
    if (this.s[this.i] !== ')') throw new Error('unclosed');
    this.i += 1;
    return assertion ? { t: 'empty' } : { t: 'group', alts };
  }

  escape(inClass) {
    const c = this.s[this.i];
    this.i += 1;
    if (c === undefined) throw new Error('dangling');
    if (CLASS_ESC[c]) return { t: 'set', m: mask(CLASS_ESC[c]) };
    if (!inClass && /[bBAZGz1-9k]/.test(c)) {
      if (c === 'k') { const m = /^<\w+>/.exec(this.s.slice(this.i)); if (m) this.i += m[0].length; }
      if (/[1-9]/.test(c)) { const m = /^\d*/.exec(this.s.slice(this.i)); this.i += m[0].length; }
      return { t: 'empty' };
    }
    if (c === 'p' || c === 'P') return this.property();
    return { t: 'set', m: mask((x) => x === this.escapeCode(c)) };
  }

  property() {
    const m = /^\{[^}]*\}/.exec(this.s.slice(this.i));
    if (m) this.i += m[0].length;
    return { t: 'set', m: mask(() => false) }; // unknown set: never claims an overlap
  }

  escapeCode(c) {
    if (c in CTRL) return CTRL[c];
    const rest = this.s.slice(this.i);
    const hex = c === 'x' ? /^[0-9a-fA-F]{2}/.exec(rest) : c === 'u' ? /^[0-9a-fA-F]{4}/.exec(rest) : null;
    if (hex) { this.i += hex[0].length; return parseInt(hex[0], 16); }
    return c.charCodeAt(0);
  }

  charClass() {
    const neg = this.s[this.i] === '^';
    if (neg) this.i += 1;
    const m = new Uint8Array(128);
    this.unknownClass = false;
    let first = true;
    while (this.i < this.s.length && (this.s[this.i] !== ']' || first)) {
      first = false;
      this.classItem(m);
    }
    if (this.s[this.i] !== ']') throw new Error('class');
    this.i += 1;
    if (this.unknownClass) return { t: 'set', m: new Uint8Array(128) }; // \p{..} member: membership unknown
    return { t: 'set', m: neg ? mask((x) => !m[x]) : m };
  }

  classItem(m) {
    const lo = this.classChar();
    if (lo.set) { for (let c = 0; c < 128; c += 1) if (lo.set[c]) m[c] = 1; return; }
    if (this.s[this.i] === '-' && this.s[this.i + 1] !== ']' && this.i + 1 < this.s.length) {
      this.i += 1;
      const hi = this.classChar();
      if (hi.set) { m[lo.code] = 1; m[45] = 1; for (let c = 0; c < 128; c += 1) if (hi.set[c]) m[c] = 1; return; }
      for (let c = lo.code; c <= hi.code; c += 1) if (c < 128) m[c] = 1;
      return;
    }
    if (lo.code < 128) m[lo.code] = 1;
  }

  classChar() {
    const c = this.s[this.i];
    this.i += 1;
    if (c !== '\\') return { code: c.charCodeAt(0) };
    const e = this.s[this.i];
    if (e === 'b') { this.i += 1; return { code: 8 }; }
    if (CLASS_ESC[e]) { this.i += 1; return { set: mask(CLASS_ESC[e]) }; }
    if (e === 'p' || e === 'P') { this.i += 1; this.property(); this.unknownClass = true; return { set: new Uint8Array(128) }; }
    this.i += 1;
    return { code: this.escapeCode(e) };
  }
}

function parseRegex(src) {
  try { return new Parser(src).parse(); } catch { return null; } // error-ok: unparseable means unclaimed
}

const overlap = (a, b) => { for (let c = 0; c < 128; c += 1) if (a[c] && b[c]) return true; return false; };
const union = (a, b) => mask((c) => a[c] || b[c]);
const EMPTY = new Uint8Array(128);

function nullable(n) {
  if (n.t === 'empty') return true;
  if (n.t === 'set') return false;
  if (n.t === 'q') return n.min === 0 || nullable(n.node);
  return n.alts.some((seq) => seq.every(nullable));
}

function firstOfSeq(seq) {
  let m = EMPTY;
  for (const n of seq) { m = union(m, firstSet(n)); if (!nullable(n)) break; }
  return m;
}

function firstSet(n) {
  if (n.t === 'empty') return EMPTY;
  if (n.t === 'set') return n.m;
  if (n.t === 'q') return firstSet(n.node);
  return n.alts.reduce((m, seq) => union(m, firstOfSeq(seq)), EMPTY);
}

/**
 * Does repeating X (followed by `rest`, then the outer body again) split a run two ways?
 * A fixed delimiter pins where X ends only when something non-nullable already
 * opened the iteration (`\/\*[\s\S]*?\*\/`); `(.*a)*` has no such opener.
 */
function splitsTwoWays(x, rest, outerFirst, anchored) {
  const xs = firstSet(x.node);
  let restNullable = true;
  for (const r of rest) {
    const hit = overlap(xs, firstSet(r));
    const variable = r.t !== 'set' && (r.t !== 'q' || r.min !== r.max);
    if (hit && variable && restNullable) return true;
    if (nullable(r)) continue;
    if (!hit) return false; // a fixed item X cannot absorb pins where X ends
    restNullable = false;
  }
  return (restNullable || !anchored) && overlap(xs, outerFirst);
}

function unboundedInside(seq, parentRest, outerFirst, anchoredIn) {
  for (let j = 0; j < seq.length; j += 1) {
    const n = seq[j];
    const rest = seq.slice(j + 1).concat(parentRest);
    const anchored = anchoredIn || seq.slice(0, j).some((p) => !nullable(p));
    if (n.t === 'q' && n.max === INF && n.node.t === 'set' && splitsTwoWays(n, rest, outerFirst, anchored)) return true;
    const inner = n.t === 'q' ? n.node : n;
    if (inner.t === 'group' && inner.alts.some((s) => unboundedInside(s, rest, outerFirst, anchored))) return true;
  }
  return false;
}

function walkQuantified(alts, visit) {
  for (const seq of alts) {
    for (const n of seq) {
      if (n.t === 'q' && n.max === INF && n.node.t === 'group' && visit(n.node)) return true;
      const inner = n.t === 'q' ? n.node : n;
      if (inner.t === 'group' && walkQuantified(inner.alts, visit)) return true;
    }
  }
  return false;
}

function nestedQuantifier(src) {
  const ast = parseRegex(src);
  if (!ast) return false;
  return walkQuantified(ast, (g) => {
    const f = g.alts.reduce((m, seq) => union(m, firstOfSeq(seq)), EMPTY);
    return g.alts.some((seq) => unboundedInside(seq, [], f, false));
  });
}

/** Do two branches match the same prefix? Fixed single atoms must agree position by position. */
function branchesOverlap(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    if (!overlap(firstSet(a[i]), firstSet(b[i]))) return false;
  }
  return len > 0;
}

function overlappingAlternation(src) {
  const ast = parseRegex(src);
  if (!ast) return false;
  return walkQuantified(ast, (g) => {
    for (let i = 0; i < g.alts.length; i += 1) {
      for (let j = i + 1; j < g.alts.length; j += 1) {
        if (branchesOverlap(g.alts[i], g.alts[j])) return true;
      }
    }
    return false;
  });
}

module.exports = { nestedQuantifier, overlappingAlternation, parseRegex };
