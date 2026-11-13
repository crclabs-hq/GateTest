'use strict';
/**
 * Regex ambiguity analysis for the redos module.
 *
 * Parses a regex SOURCE into a small AST (escapes, classes, groups, captures,
 * backreferences, lookarounds, quantifiers) and classifies how a backtracking
 * engine can blow up on it, without executing the pattern:
 *
 *   exponential  an unbounded repeat whose iterations (or whose inner repeats)
 *                can split one run of characters two ways, so every extra
 *                character doubles the work once the match fails afterwards
 *                (`(a+)+$`, `(\w+\s?)*$`, `(a|a)*x`, `^(([a-z])+.)+[A-Z]$`);
 *   polynomial   the ambiguity cannot multiply across iterations (an
 *                overlap between a delimited iteration and its own tail), so
 *                the cost is quadratic (`[^']*(?:\\'[^']*)*'`).
 *
 * Only an ambiguity that something AFTER it can fail to match is reported: a
 * repeat with nothing (or only optional items) after it succeeds on its first
 * greedy pass and never backtracks. An anchor, a lookaround or a backreference
 * after the repeat counts as failable.
 *
 * Models: a negative/positive lookahead over single characters narrows the atom
 * it guards (`(?!['\\]).` loses the quote and the backslash); a backreference
 * has the character set of the group it names; a lookaround that cannot be
 * modelled marks the finding `uncertain` (the caller must not report it as an
 * error). A pattern that is too deep, too long or too wide is `unknown`: it is
 * not checked, never passed.
 *
 * Character sets are 128-entry membership masks; two atoms overlap when some
 * ASCII code is in both. Unparseable input is `unknown`.
 */

const INF = Infinity;
const MAX_DEPTH = 120;
const MAX_LENGTH = 4000;
const MAX_ALTERNATIVES = 64;

const mask = (fn) => { const m = new Uint8Array(128); for (let c = 0; c < 128; c += 1) m[c] = fn(c) ? 1 : 0; return m; };
const isDigit = (c) => c >= 48 && c <= 57;
const isWord = (c) => isDigit(c) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isSpace = (c) => c === 32 || (c >= 9 && c <= 13);
const CLASS_ESC = {
  d: isDigit, w: isWord, s: isSpace,
  D: (c) => !isDigit(c), W: (c) => !isWord(c), S: (c) => !isSpace(c),
};
const CTRL = { n: 10, r: 13, t: 9, f: 12, v: 11, '0': 0 };
const EMPTY = new Uint8Array(128);

class TooComplex extends Error {}

class Parser {
  constructor(src) {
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
    while (this.i < this.s.length && this.s[this.i] !== '|' && this.s[this.i] !== ')') {
      seq.push(this.quantified(this.atom()));
    }
    return foldLookaheads(seq);
  }

  quantified(atom) {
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
    if (c === '.') return { t: 'set', m: mask((x) => x !== 10 && x !== 13) };
    if (c === '^') return { t: 'empty', k: 'start' };
    if (c === '$') return { t: 'empty', k: 'end' };
    return { t: 'set', m: mask((x) => x === c.charCodeAt(0)) };
  }

  group() {
    let kind = 'cap';
    let name = null;
    if (this.s[this.i] === '?') {
      const m = /^\?(:|=|!|<=|<!|P?<([A-Za-z_]\w*)>)/.exec(this.s.slice(this.i, this.i + 40));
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
    if (kind === 'pos' || kind === 'neg') return { t: 'look', neg: kind === 'neg', alts };
    if (kind === 'behind') return { t: 'empty', guard: true };
    return this.finishGroup(alts, index, name);
  }

  finishGroup(alts, index, name) {
    // A NON-capturing group of single characters IS a character set (`(?:a|b)`): the engine merges
    // such alternatives, so they cannot multiply. A capturing one is not merged (`(a|a)*b` is
    // exponential); it stays a group, flagged `single` so a repeat of it still counts as a repeat
    // over characters.
    const single = alts.every((seq) => seq.length === 1 && seq[0].t === 'set');
    const capturing = index > 0 || name !== null;
    const node = single && !capturing
      ? { t: 'set', m: mask((c) => alts.some((seq) => seq[0].m[c])) }
      : { t: 'group', alts, single };
    if (index) this.caps[index] = node;
    if (name) this.names.set(name, node);
    return node;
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
      this.i += m[0].length;
      return this.backref(Number(c + m[0]));
    }
    if (!inClass && c === 'k') {
      const m = /^<(\w+)>/.exec(this.s.slice(this.i, this.i + 40));
      if (!m) return { t: 'set', m: mask((x) => x === 107) };
      this.i += m[0].length;
      return this.backref(m[1]);
    }
    if (c === 'p' || c === 'P') return this.property();
    return { t: 'set', m: mask((x) => x === this.escapeCode(c)) };
  }

  property() {
    const m = /^\{[^}]*\}/.exec(this.s.slice(this.i, this.i + 60));
    if (m) this.i += m[0].length;
    return { t: 'set', m: mask(() => false) }; // unknown set: never claims an overlap
  }

  escapeCode(c) {
    if (c in CTRL) return CTRL[c];
    const rest = this.s.slice(this.i, this.i + 6);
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

const overlap = (a, b) => { for (let c = 0; c < 128; c += 1) if (a[c] && b[c]) return true; return false; };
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

const isVariable = (r) => r.t !== 'set' && (r.t !== 'q' || r.min !== r.max);
const worse = (a, b) => (a === 'exponential' || b === 'exponential' ? 'exponential' : a || b || null);

// ---- Can the continuation fail? ----
//
// Backtracking explodes only if the match can FAIL after the ambiguous repeat has consumed its run. The
// question is asked of the continuation (everything after the repeat, parents included): is there a run
// character c and a following symbol f (a character the repeat cannot take, or end of input) such that the
// continuation matches no prefix of c^m f for every m the repeat could stop at? `(a+)+a` cannot fail (one
// character is given back); `(a+)+(?:x|$)` and `(a+)+(?:\s|$)` can (f = '!'). An alternation fails only
// where every branch fails. Guards (unmodelled lookarounds) are tried both ways: a failure that survives
// the optimistic reading is definite, one that needs the pessimistic reading is uncertain.
const PROBE_RUN = 3;

function matchNode(node, input, pos, guardValue, kont) {
  switch (node.t) {
    case 'set': return pos < input.length && node.m[input[pos]] === 1 && kont(pos + 1);
    case 'empty': return assertionHolds(node, input, pos, guardValue) && kont(pos);
    case 'look': {
      const inside = node.alts.some((seq) => matchSeq(seq, 0, input, pos, guardValue, () => true));
      return (node.neg ? !inside : inside) && kont(pos);
    }
    case 'bref': { const t = refTarget(node); return t ? matchNode(t, input, pos, guardValue, kont) : kont(pos); }
    case 'group': return node.alts.some((seq) => matchSeq(seq, 0, input, pos, guardValue, kont));
    case 'q': return matchRepeat(node, 0, input, pos, guardValue, kont);
    default: return false;
  }
}

function matchRepeat(q, count, input, pos, guardValue, kont) {
  if (count >= q.min && kont(pos)) return true;
  if (count >= Math.min(q.max, input.length + q.min)) return false;
  return matchNode(q.node, input, pos, guardValue, (next) => (next === pos && count >= q.min ? false : matchRepeat(q, count + 1, input, next, guardValue, kont)));
}

function matchSeq(seq, i, input, pos, guardValue, kont) {
  if (i === seq.length) return kont(pos);
  return matchNode(seq[i], input, pos, guardValue, (next) => matchSeq(seq, i + 1, input, next, guardValue, kont));
}

function assertionHolds(node, input, pos, guardValue) {
  if (node.guard) return guardValue;
  const wordAt = (i) => i >= 0 && i < input.length && isWord(input[i]);
  switch (node.k) {
    case 'end': return pos === input.length;
    case 'start': return false; // the repeat has consumed at least one character
    case 'wordb': return wordAt(pos - 1) !== wordAt(pos);
    case 'nwordb': return wordAt(pos - 1) === wordAt(pos);
    default: return guardValue;
  }
}

/** Every set mask appearing in the continuation, for choosing probe characters that matter to it. */
function alphabetOf(nodes, out = new Set()) {
  for (const n of nodes) {
    if (n.t === 'set') { for (let c = 0; c < 128; c += 1) if (n.m[c]) out.add(c); }
    else if (n.t === 'q') alphabetOf([n.node], out);
    else if (n.t === 'group' || n.t === 'look') n.alts.forEach((seq) => alphabetOf(seq, out));
    else if (n.t === 'bref') { const t = refTarget(n); if (t) alphabetOf([t], out); }
  }
  return out;
}

const PROBE_BASE = [97, 48, 32, 65, 95, 45, 44, 46, 33, 10, 120, 98, 34, 39];

/** @returns {'definite'|'maybe'|null} whether a failing continuation exists for a repeat over `bodyFirst`. */
function continuationFailure(cont, bodyFirst, bodyAll = bodyFirst) {
  if (cont.length === 0) return null;
  const alphabet = alphabetOf(cont);
  const pool = [...new Set([...PROBE_BASE, ...alphabet])].filter((c) => c < 128);
  const runs = pool.filter((c) => bodyFirst[c]).slice(0, 12);
  // the next symbol must be one the repeat cannot take anywhere in its body, or it would simply continue
  // or one that can only START a further iteration (then the iteration needs more and can die there)
  const nexts = [-1, ...pool.filter((c) => !bodyAll[c] || bodyFirst[c]).slice(0, 18)];
  let maybe = false;
  for (const c of runs) {
    for (const f of nexts) {
      const fails = (guardValue) => {
        for (let m = 0; m < PROBE_RUN; m += 1) {
          const input = Array(m + 1).fill(c); // the repeat's last character, then m given-back ones
          if (f >= 0) input.push(f);
          if (matchSeq(cont, 0, input, 1, guardValue, () => true)) return false;
        }
        return true;
      };
      if (fails(true)) return 'definite';
      if (fails(false)) maybe = true;
    }
  }
  return maybe ? 'maybe' : null;
}


/** Does a guard (an unmodelled lookaround) sit inside `node`? */
function hasGuard(node) {
  if (node._g !== undefined) return node._g;
  let r = false;
  if (node.t === 'empty') r = node.guard === true;
  else if (node.t === 'q') r = hasGuard(node.node);
  else if (node.t === 'group') r = node.alts.some((seq) => seq.some(hasGuard));
  node._g = r;
  return r;
}

/**
 * Does repeating X (followed by `rest`, then the outer body again) split a run two ways?
 * Returns 'exponential', 'polynomial' or null. A fixed delimiter pins where X ends
 * only when something non-nullable already opened the iteration.
 */
function splitsTwoWays(x, rest, outerFirst, anchored, root) {
  const xs = firstSet(x.node);
  let restNullable = true;
  for (const r of rest) {
    const hit = overlap(xs, firstSet(r));
    if (hit && isVariable(r) && restNullable) return 'exponential';
    if (nullable(r)) continue;
    if (!hit) return null;
    restNullable = false;
  }
  if (!overlap(xs, outerFirst)) return null;
  if (!anchored) return 'exponential';
  // Anchored: the run can cross into the next iteration only if X can absorb the start of that
  // iteration up to a variable repeat (then every boundary splits n ways and the splits multiply).
  // A fixed prefix X cannot absorb (`\\'` after `[^']*`) pins the boundary: quadratic at worst.
  return restNullable && absorbsIterationStart(xs, root) ? 'exponential' : (restNullable ? 'polynomial' : null);
}

function absorbsIterationStart(xs, root) {
  for (const n of root) {
    const f = firstSet(n);
    if (isVariable(n) && overlap(xs, f)) return true;
    if (nullable(n)) continue;
    if (!overlap(xs, f)) return false;
  }
  return true;
}

const repeatsCharacters = (node) => node.t === 'set' || (node.t === 'group' && node.single === true);

function unboundedInside(seq, parentRest, outerFirst, anchoredIn, rootIn) {
  const root = rootIn || seq;
  let best = null;
  for (let j = 0; j < seq.length; j += 1) {
    const n = seq[j];
    const rest = seq.slice(j + 1).concat(parentRest);
    const anchored = anchoredIn || seq.slice(0, j).some((p) => !nullable(p));
    if (n.t === 'q' && n.max === INF && repeatsCharacters(n.node)) best = worse(best, splitsTwoWays(n, rest, outerFirst, anchored, root));
    const inner = n.t === 'q' ? n.node : n;
    if (inner.t === 'group') for (const s of inner.alts) best = worse(best, unboundedInside(s, rest, outerFirst, anchored, root));
  }
  return best;
}

/**
 * Two branches of a repeated group match the same prefix AND the longer one's
 * remainder can still continue the loop. A remainder the loop cannot take
 * (`'(?:\\'|[^'])*'`: after a lone backslash the quote ends the loop) leaves a
 * dead end, which is linear.
 */
function branchesOverlap(rawA, rawB, bodyFirst) {
  const a = rawA.filter((n) => n.t !== 'empty' && n.t !== 'look');
  const b = rawB.filter((n) => n.t !== 'empty' && n.t !== 'look');
  const len = Math.min(a.length, b.length);
  if (len === 0) return null;
  for (let i = 0; i < len; i += 1) if (!overlap(firstSet(a[i]), firstSet(b[i]))) return null;
  const longer = a.length >= b.length ? a : b;
  const remainder = longer.slice(len);
  if (remainder.length === 0) return 'exponential';
  if (excludedByTrailingLookahead(a.length >= b.length ? rawB : rawA, remainder)) return null;
  // Every required item of the remainder must be something the loop itself can take, or the two parses
  // never meet again (`\\[(?:...)*\\]` against a `.` that excludes `]`): a dead end. A dead end that first
  // runs an unbounded repeat the loop can also take costs O(n) per entry: quadratic, not exponential.
  let runsRepeat = false;
  for (const n of remainder) {
    const takes = overlap(firstSet(n), bodyFirst);
    if (takes && isVariable(n)) runsRepeat = true;
    if (nullable(n)) continue;
    if (!takes) return runsRepeat ? 'polynomial' : null;
  }
  return 'exponential';
}

/**
 * `\\$(?!\\{)` against `\\$\\{…`: the shorter branch ends in a NEGATIVE lookahead naming exactly what the longer
 * branch needs next, so the two can never both apply.
 */
function excludedByTrailingLookahead(rawShorter, remainder) {
  const last = rawShorter[rawShorter.length - 1];
  if (!last || last.t !== 'look' || !last.neg) return false;
  return last.alts.some((seq) => seq.length > 0 && seq.every((n, i) => {
    const r = remainder[i];
    const allowed = n.t === 'set' || n.t === 'bref' ? singleSetOf(n) : null;
    if (!allowed || !r) return false;
    const rm = r.t === 'set' ? r.m : (r.t === 'q' && r.min === 1 && r.max === 1 ? singleSetOf(r.node) : null);
    return rm !== null && rm.every((v, c) => !v || allowed[c]);
  }));
}

function loopFinding(g, found, cont) {
  const bodyFirst = g.alts.reduce((m, seq) => union(m, firstOfSeq(seq)), EMPTY);
  let kind = null;
  let shape = null;
  for (const seq of g.alts) {
    const k = unboundedInside(seq, [], bodyFirst, false);
    if (k) { kind = worse(kind, k); shape = shape || 'nested'; }
  }
  if (g.alts.length > MAX_ALTERNATIVES) found.unknown = true;
  const alt = g.alts.length > 1 && g.alts.length <= MAX_ALTERNATIVES ? alternativesOverlap(g.alts, bodyFirst) : null;
  if (alt && (alt === 'exponential' || kind !== 'exponential')) {
    kind = worse(kind, alt);
    shape = alt === 'exponential' || !shape ? 'alternation' : shape;
  }
  if (!kind) return null;
  const bodyAll = mask((c) => alphabetOf(g.alts.flat()).has(c));
  const failure = continuationFailure(cont, bodyFirst, bodyAll); // can anything after the repeat fail?
  if (!failure) return null;
  return { kind, shape, uncertain: failure === 'maybe' || hasGuard({ t: 'group', alts: g.alts }) };
}

function alternativesOverlap(alts, bodyFirst) {
  let best = null;
  for (let i = 0; i < alts.length && best !== 'exponential'; i += 1) {
    for (let j = i + 1; j < alts.length; j += 1) best = worse(best, branchesOverlap(alts[i], alts[j], bodyFirst));
  }
  return best;
}

/**
 * Two unbounded repeats over overlapping characters with only optional items
 * between them (`\\s*(?:\\))*\\s*x`) share one run of characters n ways, so a
 * failing match costs n^2. Polynomial, never exponential.
 */
function adjacentFinding(seq, cont) {
  for (let i = 0; i < seq.length; i += 1) {
    const a = seq[i];
    if (a.t !== 'q' || a.max !== INF || a.node.t !== 'set') continue;
    for (let j = i + 1; j < seq.length; j += 1) {
      const b = seq[j];
      if (b.t === 'q' && b.max === INF && b.node.t === 'set' && overlap(a.node.m, b.node.m)) {
        if (continuationFailure(seq.slice(j + 1).concat(cont), a.node.m)) return { kind: 'polynomial', shape: 'adjacent', uncertain: false };
        break;
      }
      if (!nullable(b) || b.t === 'empty') break;
    }
  }
  return null;
}

/** Visit every unbounded-quantified group that something can still fail after. */
function walk(alts, contParent, found) {
  for (const seq of alts) {
    for (let j = 0; j < seq.length; j += 1) {
      const n = seq[j];
      const cont = seq.slice(j + 1).concat(contParent);
      if (j === 0 && !found.hit) {
        const adj = adjacentFinding(seq, contParent);
        if (adj) found.hit = adj;
      }
      if (n.t === 'q' && n.max === INF && n.node.t === 'group') {
        const f = loopFinding(n.node, found, cont);
        if (f && (!found.hit || (f.kind === 'exponential' && found.hit.kind !== 'exponential'))) found.hit = f;
      }
      const inner = n.t === 'q' ? n.node : n;
      if (inner.t === 'group') walk(inner.alts, cont, found);
    }
  }
}

/**
 * @returns {{ kind: 'exponential'|'polynomial'|null, shape: 'nested'|'alternation'|null,
 *             uncertain: boolean, unknown: boolean }}
 */
function analyzeRegex(src) {
  const none = { kind: null, shape: null, uncertain: false, unknown: false };
  const text = String(src);
  if (text.length > MAX_LENGTH) return { ...none, unknown: true };
  let ast;
  try { ast = new Parser(text).parse(); } catch (e) {
    // too deep is NOT CHECKED; text that is not a regex at all (a division the extractor took for one) is nothing to check
    return e instanceof TooComplex ? { ...none, unknown: true } : none;
  }
  const found = { hit: null, unknown: false };
  try { walk(ast, [], found); } catch { return { ...none, unknown: true }; }
  if (!found.hit) return { ...none, unknown: found.unknown };
  return { kind: found.hit.kind, shape: found.hit.shape, uncertain: found.hit.uncertain, unknown: found.unknown };
}

function nestedQuantifier(src) {
  const a = analyzeRegex(src);
  return a.kind !== null && a.shape === 'nested';
}

function overlappingAlternation(src) {
  const a = analyzeRegex(src);
  return a.kind !== null && a.shape === 'alternation';
}

module.exports = { analyzeRegex, nestedQuantifier, overlappingAlternation };
