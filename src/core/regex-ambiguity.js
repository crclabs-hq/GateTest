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
const {
  INF, MAX_LENGTH, MAX_ALTERNATIVES, EMPTY, TooComplex, BudgetExceeded, startMeter, charge, stepsUsed, Parser,
  mask, overlap, union, singleSetOf, nullable, firstSet, firstOfSeq,
} = require('./regex-ast');
const { continuationFailure, alphabetOf } = require('./regex-continuation');

const isVariable = (r) => r.t !== 'set' && (r.t !== 'q' || r.min !== r.max);
const worse = (a, b) => (a === 'exponential' || b === 'exponential' ? 'exponential' : a || b || null);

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
    charge();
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
    charge();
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
    charge(1 + (rest.length >> 4));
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
 * dead end, which costs O(1) per entry (constant, not growing with the input).
 */
function branchesOverlap(rawA, rawB, bodyFirst) {
  const a = rawA.filter((n) => n.t !== 'empty' && n.t !== 'look');
  const b = rawB.filter((n) => n.t !== 'empty' && n.t !== 'look');
  const len = Math.min(a.length, b.length);
  charge(1 + len);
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

/** The union of every character any set in `nodes` can take (computed once, not per code point). */
function alphabetMask(nodes) {
  const chars = alphabetOf(nodes);
  charge(1 + (chars.size >> 5));
  return mask((c) => chars.has(c));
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
  const bodyAll = alphabetMask(g.alts.flat());
  const failure = continuationFailure(cont, bodyFirst, bodyAll, g.alts); // can anything after the repeat fail?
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
      charge();
      if (b.t === 'q' && b.max === INF && b.node.t === 'set' && overlap(a.node.m, b.node.m)) {
        if (continuationFailure(seq.slice(j + 1).concat(cont), a.node.m, a.node.m, [[a.node]])) return { kind: 'polynomial', shape: 'adjacent', uncertain: false };
        break;
      }
      if (!nullable(b) || b.t === 'empty') break;
    }
  }
  return null;
}

/**
 * A BOUNDED outer repeat over an ambiguous inner repeat (`(a+){1,5}b`): the inner run can be split among at most
 * `max` iterations, so the cost is polynomial of degree `max` (measured: degree 5, 160 characters cost 4 CPU s),
 * not exponential. `(a{1,3}){1,3}b` has no unbounded inner repeat and is constant.
 */
function boundedFinding(n, cont) {
  const g = n.node;
  const bodyFirst = g.alts.reduce((m, seq) => union(m, firstOfSeq(seq)), EMPTY);
  if (!g.alts.some((seq) => unboundedInside(seq, [], bodyFirst, false))) return null;
  const bodyAll = alphabetMask(g.alts.flat());
  const failure = continuationFailure(cont, bodyFirst, bodyAll, g.alts);
  if (!failure) return null;
  return { kind: 'polynomial', shape: 'nested', degree: n.max, uncertain: failure === 'maybe' || hasGuard({ t: 'group', alts: g.alts }) };
}

/** Visit every unbounded-quantified group that something can still fail after. */
function walk(alts, contParent, found) {
  for (const seq of alts) {
    for (let j = 0; j < seq.length; j += 1) {
      const n = seq[j];
      const cont = seq.slice(j + 1).concat(contParent);
      charge(1 + (cont.length >> 4));
      if (j === 0 && !found.hit) {
        const adj = adjacentFinding(seq, contParent);
        if (adj) found.hit = adj;
      }
      if (n.t === 'q' && n.max === INF && n.node.t === 'group') {
        const f = loopFinding(n.node, found, cont);
        if (f && (!found.hit || (f.kind === 'exponential' && found.hit.kind !== 'exponential'))) found.hit = f;
      }
      if (n.t === 'q' && n.max !== INF && n.max >= 2 && n.node.t === 'group' && !found.hit) {
        const f = boundedFinding(n, cont);
        if (f) found.hit = f;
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
// Work allowed for ONE pattern, in meter steps (see regex-ast.js). A pattern that needs more is reported NOT CHECKED.
const PATTERN_BUDGET = 100000;
// Unknown flags run the analysis under eight flag sets that share one meter.
const UNKNOWN_FLAGS_BUDGET = PATTERN_BUDGET * 2;

function analyzeRegex(src, flags = '') {
  const none = { kind: null, shape: null, uncertain: false, unknown: true, reason: 'budget' };
  try {
    const out = flags !== null ? analyzeKnown(src, String(flags)) : analyzeUnknownFlags(src);
    return { ...out, steps: stepsUsed() };
  } catch (e) {
    if (e instanceof BudgetExceeded) return { ...none, steps: stepsUsed() };
    throw e;
  }
}

const FLAG_COMBOS = ['', 'i', 's', 'm', 'is', 'im', 'sm', 'ism'];

/**
 * The flags are not statically known (`new RegExp(src, flags)` with a variable). When the verdict is the same under
 * every i/s/m combination it is reported as is; when it DEPENDS on a flag the result is uncertain and says which
 * flags change it: `conditional: { when: 'unless'|'only', flags: ['i'] }`.
 */
function analyzeUnknownFlags(src) {
  startMeter(UNKNOWN_FLAGS_BUDGET);
  const base = analyzeKnown(src, '', true);
  const all = FLAG_COMBOS.map((f) => analyzeKnown(src, f, true));
  if (all.every((a) => a.kind === base.kind)) return base;
  const relevant = ['i', 's', 'm'].filter((f) => analyzeKnown(src, f, true).kind !== base.kind);
  const worst = all.find((a) => a.kind === 'exponential') || all.find((a) => a.kind) || base;
  if (base.kind) return { ...base, uncertain: true, conditional: { when: 'unless', flags: relevant } };
  return { ...worst, uncertain: true, conditional: { when: 'only', flags: relevant } };
}

function analyzeKnown(src, flags, shared = false) {
  const none = { kind: null, shape: null, uncertain: false, unknown: false };
  const text = String(src);
  if (text.length > MAX_LENGTH) return { ...none, unknown: true, reason: 'length' };
  if (!shared) startMeter(PATTERN_BUDGET);
  let ast;
  try { ast = new Parser(text, String(flags)).parse(); } catch (e) {
    // too deep is NOT CHECKED; text that is not a regex at all (a division the extractor took for one) is nothing to check
    return e instanceof TooComplex ? { ...none, unknown: true, reason: e.message === 'syntax' ? 'syntax' : 'depth' } : none;
  }
  const found = { hit: null, unknown: false };
  try { walk(ast, [], found); } catch (e) {
    if (e instanceof BudgetExceeded) throw e;
    // a continuation too long for the matcher's recursion is a pattern too deep to analyse, not a quiet one
    return { ...none, unknown: true, reason: e instanceof RangeError ? 'depth' : 'error' };
  }
  if (!found.hit) return { ...none, unknown: found.unknown, ...(found.unknown ? { reason: 'width' } : {}) };
  return { kind: found.hit.kind, shape: found.hit.shape, uncertain: found.hit.uncertain, unknown: found.unknown, ...(found.hit.degree ? { degree: found.hit.degree } : {}) };
}

function nestedQuantifier(src) {
  const a = analyzeRegex(src);
  return a.kind !== null && a.shape === 'nested';
}

function overlappingAlternation(src) {
  const a = analyzeRegex(src);
  return a.kind !== null && a.shape === 'alternation';
}

module.exports = { analyzeRegex, nestedQuantifier, overlappingAlternation, PATTERN_BUDGET };
