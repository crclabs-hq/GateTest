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
 * Character sets are membership masks over ASCII and six categories of code
 * points of 128 and above (regex-charset.js); two atoms overlap when some entry
 * is in both. Unparseable input is `unknown` (reason `unparseable`): not checked.
 */
const {
  INF, MAX_LENGTH, MAX_ALTERNATIVES, EMPTY, TooComplex, BudgetExceeded, startMeter, charge, stepsUsed, sliced, Parser,
  mask, overlap, union, singleSetOf, nullable, firstSet, firstOfSeq,
} = require('./regex-ast');
const { setMode, continuationFailure, alphabetOf, alwaysMatches } = require('./regex-continuation');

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
 * A branch written `(?:{[\\d,]+})` is the sequence `{`, `[\\d,]+`, `}`: a group with one alternative and no quantifier
 * adds nothing but brackets, and comparing it to a one-character branch as a single "item" hides that it is longer.
 */
function flattenGroups(seq) {
  const out = [];
  for (const n of seq) {
    charge();
    if (n.t === 'group' && n.alts.length === 1) out.push(...flattenGroups(n.alts[0]));
    else out.push(n);
  }
  return out;
}

/**
 * Two branches of a repeated group match the same prefix AND the longer one's
 * remainder can still continue the loop. A remainder the loop cannot take
 * (`'(?:\\'|[^'])*'`: after a lone backslash the quote ends the loop) leaves a
 * dead end, which costs O(1) per entry (constant, not growing with the input).
 */
function branchesOverlap(rawA, rawB, bodyFirst) {
  const a = flattenGroups(rawA).filter((n) => n.t !== 'empty' && n.t !== 'look');
  const b = flattenGroups(rawB).filter((n) => n.t !== 'empty' && n.t !== 'look');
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
    // quadratic only if the dead end can be ENTERED again inside its own run: the run's characters must be able to start this branch
    if (takes && isVariable(n) && overlap(firstSet(n), firstSet(longer[0]))) runsRepeat = true;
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

function loopFinding(n, found, ctx) {
  const g = n.node;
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
  const failure = continuationFailure(buildCont(ctx), bodyFirst, bodyAll, g.alts, n); // can anything after the repeat fail?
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
function adjacentFinding(seq, ctx) {
  for (let i = 0; i < seq.length; i += 1) {
    const a = seq[i];
    if (a.t !== 'q' || a.max !== INF || a.node.t !== 'set') continue;
    for (let j = i + 1; j < seq.length; j += 1) {
      const b = seq[j];
      charge();
      if (b.t === 'q' && b.max === INF && b.node.t === 'set' && overlap(a.node.m, b.node.m)) {
        if (continuationFailure(buildCont(frame(seq, j + 1, ctx)), a.node.m, a.node.m, [[a.node]])) return { kind: 'polynomial', shape: 'adjacent', uncertain: false };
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
function boundedFinding(n, ctx) {
  const g = n.node;
  const bodyFirst = g.alts.reduce((m, seq) => union(m, firstOfSeq(seq)), EMPTY);
  if (!g.alts.some((seq) => unboundedInside(seq, [], bodyFirst, false))) return null;
  const bodyAll = alphabetMask(g.alts.flat());
  const failure = continuationFailure(buildCont(ctx), bodyFirst, bodyAll, g.alts);
  if (!failure) return null;
  return { kind: 'polynomial', shape: 'nested', degree: n.max, uncertain: failure === 'maybe' || hasGuard({ t: 'group', alts: g.alts }) };
}

// What follows a repeat matters only as far as the symbolic input reaches: the probes are at most PROBE_RUN + 1
// characters long, so once CONT_REQUIRED atoms that each need a character have been seen, the rest cannot change
// whether the continuation fails (a failure of that prefix is a failure of the whole). Everything before them,
// optional or not, is kept, so a literal run is never copied or matched per repeat.
const CONT_REQUIRED = 5;

/** A place in the pattern: the atoms after `from` in `seq`, then whatever follows the enclosing group (`parent`). */
function frame(seq, from, parent) {
  if (!seq._inert) { // seq._inert[k]: every atom from k on always matches
    const inert = new Array(seq.length + 1).fill(true);
    for (let k = seq.length - 1; k >= 0; k -= 1) inert[k] = inert[k + 1] && alwaysMatches(seq[k]);
    seq._inert = inert;
  }
  return { seq, from, parent, tail: seq.length - from + (parent ? parent.tail : 0), inert: seq._inert[from] && (!parent || parent.inert) };
}

/** The continuation as a flat atom list, from a linked list of (sequence, start) frames, cut as above. */
function buildCont(ctx) {
  const out = [];
  if (ctx.inert) return out; // everything after is optional and cannot fail: there is nothing to match
  let required = 0;
  for (let f = ctx; f; f = f.parent) {
    for (let k = f.from; k < f.seq.length; k += 1) {
      const atom = f.seq[k];
      charge();
      out.push(atom);
      if (!nullable(atom) && (required += 1) >= CONT_REQUIRED) return out;
    }
  }
  return out;
}

/** One pass over the pattern: every place that can hold a finding, in order, none evaluated yet. */
function collect(alts, ctxParent, out) {
  for (const seq of alts) {
    for (let j = 0; j < seq.length; j += 1) {
      const n = seq[j];
      const ctx = frame(seq, j + 1, ctxParent);
      charge();
      if (j === 0) out.push({ kind: 'adjacent', tail: seq.length + (ctxParent ? ctxParent.tail : 0), run: () => adjacentFinding(seq, ctxParent) });
      if (n.t === 'q' && n.max === INF && n.node.t === 'group') out.push({ kind: 'loop', tail: ctx.tail, run: (found) => loopFinding(n, found, ctx) });
      if (n.t === 'q' && n.max !== INF && n.max >= 2 && n.node.t === 'group') out.push({ kind: 'bounded', tail: ctx.tail, run: () => boundedFinding(n, ctx) });
      const inner = n.t === 'q' ? n.node : n;
      if (inner.t === 'group') collect(inner.alts, ctx, out);
    }
  }
}

/**
 * Evaluate the candidates in order, each with its own slice of the budget, and keep what is proven: a candidate that
 * runs out of its slice is skipped (`found.incomplete`), a definite exponential ends the search, and a finding
 * already made is never thrown away because a later candidate was too costly.
 */
// How bad a finding is, for choosing among several: exponential first, then the polynomial degree, then a certain
// finding over an uncertain one, then the shape that is reported over the one that is only classified.
const SHAPE_RANK = { nested: 3, alternation: 2, adjacent: 0 };
const severityOf = (f) => (f.kind === 'exponential' ? 1000 : 0) + (f.degree || 2) * 10 + (f.uncertain ? 0 : 5) + (SHAPE_RANK[f.shape] || 1);

function evaluate(candidates, found) {
  const settled = () => found.hit && found.hit.kind === 'exponential' && !found.hit.uncertain;
  const apply = (cand, slice) => {
    // adjacent repeats are quadratic at most: not worth looking for once anything was found
    if (cand.kind === 'adjacent' && found.hit) return { ok: true };
    const r = sliced(slice, () => cand.run(found));
    const f = r.ok ? r.value : null;
    if (f && (!found.hit || severityOf(f) > severityOf(found.hit))) found.hit = f;
    return r;
  };
  // Round one: the places with the least after them first (the work to check a place grows with what follows it), each
  // with a small slice and the round with a small allowance in all, so a cheap proof is not starved by expensive places.
  const ranked = candidates.map((c, i) => [c, i]).sort((x, y) => x[0].tail - y[0].tail || x[1] - y[1]).map((x) => x[0]);
  const started = stepsUsed();
  const left = new Set(candidates);
  for (const cand of ranked) {
    if (settled()) return;
    if (stepsUsed() - started > PATTERN_BUDGET * QUICK_ROUND_SHARE) break;
    const r = apply(cand, QUICK_CANDIDATE_BUDGET);
    if (r.ok) left.delete(cand);
    else if (r.exhausted) { found.incomplete = true; return; }
  }
  // Round two: whatever is left, in the order of the pattern, each with the full slice.
  for (const cand of candidates) {
    if (!left.has(cand)) continue;
    if (settled()) return;
    const r = apply(cand, CANDIDATE_BUDGET);
    if (r.ok) continue;
    found.incomplete = true;
    if (r.exhausted) return;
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
// A candidate (a repeat and what follows it) retried after the quick round may spend this much; the pattern's own budget bounds the sum.
const CANDIDATE_BUDGET = 50000;
// Round one of the candidate search: a small slice per place, and at most this share of the budget in all.
const QUICK_CANDIDATE_BUDGET = 600;
const QUICK_ROUND_SHARE = 0.2;

/**
 * `opts.endAnchored`: the call site anchors the match at the end without a `$` (Python `re.fullmatch`); the pattern is
 * judged as if followed by one, added to the parsed pattern (not to its text, which a `(?x)` comment could swallow).
 */
function analyzeRegex(src, flags = '', opts = {}) {
  const none = { kind: null, shape: null, uncertain: false, unknown: true, reason: 'budget' };
  unmodelled = false;
  const end = opts.endAnchored === true;
  const python = opts.python === true;
  try {
    const out = flags !== null ? analyzeKnown(src, String(flags), false, end, python) : analyzeUnknownFlags(src, end, python);
    return { ...out, steps: stepsUsed(), ...(unmodelled ? { unmodelled: true } : {}) };
  } catch (e) {
    if (e instanceof BudgetExceeded) return { ...none, steps: stepsUsed() };
    throw e;
  }
}

const FLAG_COMBOS = ['', 'i', 's', 'm', 'is', 'im', 'sm', 'ism'];
// set by the parse of the pattern being analysed: it holds a construct the model does not implement in full
let unmodelled = false;

/**
 * The flags are not statically known (the RegExp constructor's second argument is a variable). When the verdict is the same under
 * every i/s/m combination it is reported as is; when it DEPENDS on a flag the result is uncertain and says which
 * flags change it: `conditional: { when: 'unless'|'only', flags: ['i'] }`. The eight sets share one meter. Each set's
 * verdict is kept as it is established: if the meter runs out part-way the result is built from the sets that were
 * evaluated and says which were not (`flagSets`), and is NOT CHECKED only when none of them found anything.
 */
function analyzeUnknownFlags(src, end, python) {
  startMeter(UNKNOWN_FLAGS_BUDGET);
  const verdicts = {};
  for (const f of FLAG_COMBOS) {
    try { verdicts[f] = analyzeKnown(src, f, true, end, python); } catch (e) {
      if (!(e instanceof BudgetExceeded)) throw e;
      break;
    }
    // text that cannot be analysed at all (too long, too deep, not a regex) is the same under every flag set
    if (f === '' && verdicts[f].unknown && !verdicts[f].kind && verdicts[f].reason !== 'budget') return verdicts[f];
  }
  const names = (pick) => FLAG_COMBOS.filter((f) => verdicts[f] && pick(verdicts[f]));
  const found = names((v) => v.kind);
  const open = FLAG_COMBOS.filter((f) => !verdicts[f] || (!verdicts[f].kind && verdicts[f].unknown));
  const rank = (v) => (v.kind === 'exponential' ? 2 : 1);
  const worst = found.map((f) => verdicts[f]).sort((x, y) => rank(y) - rank(x))[0];
  if (open.length) {
    if (!worst) return { kind: null, shape: null, uncertain: false, unknown: true, reason: 'budget' };
    return { ...worst, uncertain: true, flagSets: { found, clear: names((v) => !v.kind && !v.unknown), notEvaluated: open } };
  }
  const base = verdicts[''];
  if (FLAG_COMBOS.every((f) => verdicts[f].kind === base.kind)) return base;
  const relevant = ['i', 's', 'm'].filter((f) => verdicts[f].kind !== base.kind);
  if (base.kind) return { ...base, uncertain: true, conditional: { when: 'unless', flags: relevant } };
  return { ...worst, uncertain: true, conditional: { when: 'only', flags: relevant } };
}

function analyzeKnown(src, flags, shared = false, end = false, python = false) {
  // Python is Unicode-aware and its flags argument is not read; JS is under /iu or /iv
  const wide = python || (flags.includes('i') && /[uv]/.test(flags));
  setMode({ python, unicodeWords: wide, wideFold: wide });
  const none = { kind: null, shape: null, uncertain: false, unknown: false };
  const text = String(src);
  if (text.length > MAX_LENGTH) return { ...none, unknown: true, reason: 'length' };
  if (!shared) startMeter(PATTERN_BUDGET);
  let ast;
  const parser = new Parser(text, String(flags), python);
  try { ast = parser.parse(); unmodelled = unmodelled || parser.unmodelled; } catch (e) {
    // too deep, a syntax error, or syntax the parser does not know (`(?(1)a|b)`): NOT CHECKED, never a quiet pass
    if (e instanceof TooComplex) return { ...none, unknown: true, reason: e.message === 'syntax' ? 'syntax' : 'depth' };
    return { ...none, unknown: true, reason: 'unparseable' };
  }
  if (end) ast = [[{ t: 'group', alts: ast, single: false }, { t: 'empty', k: 'end' }]];
  const found = { hit: null, unknown: false, incomplete: false };
  let failure = null;
  try {
    const candidates = [];
    collect(ast, null, candidates);
    evaluate(candidates, found);
  } catch (e) {
    if (e instanceof BudgetExceeded) throw e; // the collecting pass ran out of the whole budget: nothing was established
    // a continuation too long for the matcher's recursion is a pattern too deep to analyse, not a quiet one
    failure = e instanceof RangeError ? 'depth' : 'error';
    found.incomplete = true;
  }
  if (!found.hit) {
    if (found.incomplete) return { ...none, unknown: true, reason: failure || 'budget' };
    return { ...none, unknown: found.unknown, ...(found.unknown ? { reason: 'width' } : {}) };
  }
  return {
    kind: found.hit.kind, shape: found.hit.shape, uncertain: found.hit.uncertain, unknown: found.unknown,
    ...(found.hit.degree ? { degree: found.hit.degree } : {}), ...(found.incomplete ? { incomplete: true } : {}),
  };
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
