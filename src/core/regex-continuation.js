'use strict';
/**
 * "Can the continuation fail?" for the redos analysis: a small backtracking matcher over the regex AST
 * (src/core/regex-ast.js) run on symbolic inputs. See regex-ambiguity.js for how the verdict is used.
 */
const { isWord, mask, refTarget, charge, SIZE, NON_ASCII } = require('./regex-ast');
const { NW, ND } = require('./regex-charset');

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

// What the pattern's dialect does with characters the probes do not tell apart, set per pattern (regex-ambiguity.js):
// Python's back-reference to a group that took no part fails; in Python and under JS /iu, \w and \b take more than
// ASCII, and case folding joins s, k and i to code points of 128 and above (U+017F, U+212A, U+0131).
let mode = { python: false, unicodeWords: false, wideFold: false };
function setMode(next) { mode = next; }
const WIDE_FOLDS = [73, 75, 83, 105, 107, 115];
/** Does the set read a code point of 128 or above, which the probe alphabet collapses into its category? */
const readsOther = (m) => NON_ASCII.some((c) => m[c] === 1) || (mode.wideFold && WIDE_FOLDS.some((c) => m[c] === 1));
// Python's \b reads letters, numbers and digits of 128 and above as word characters; JS reads ASCII only (under /iu, also
// two letters: then the exactness check below calls a boundary after such a run uncertain)
const wordOf = (c) => isWord(c) || (mode.python && (c === NW || c === ND));

function matchNode(node, input, pos, guardValue, kont) {
  charge();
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
  charge();
  if (count >= q.min && kont(pos)) return true;
  if (count >= Math.min(q.max, input.length + q.min)) return false;
  return matchNode(q.node, input, pos, guardValue, (next) => (next === pos && count >= q.min ? false : matchRepeat(q, count + 1, input, next, guardValue, kont)));
}

function matchSeq(seq, i, input, pos, guardValue, kont) {
  if (i === seq.length) return kont(pos);
  return matchNode(seq[i], input, pos, guardValue, (next) => matchSeq(seq, i + 1, input, next, guardValue, kont));
}

/**
 * The continuation proper: the same match as matchSeq with the final continuation fixed, so "does seq[i..] match from
 * pos" has one answer per (i, pos) and a failure is remembered. A run of optional items (`(a|a)*(a|a)*...$`) then
 * costs items x positions instead of every way of dividing the input among them.
 */
function matchTop(seq, i, input, pos, guardValue, failed) {
  if (i === seq.length) return true;
  const key = i * 64 + pos;
  if (failed.has(key)) return false;
  const ok = matchNode(seq[i], input, pos, guardValue, (next) => matchTop(seq, i + 1, input, next, guardValue, failed));
  if (!ok) failed.add(key);
  return ok;
}

function assertionHolds(node, input, pos, guardValue) {
  if (node.guard) return guardValue;
  const wordAt = (i) => i >= 0 && i < input.length && wordOf(input[i]);
  switch (node.k) {
    case 'end': return pos === input.length;
    case 'mend': return pos === input.length || input[pos] === 10 || input[pos] === 13;
    case 'start': return false; // the repeat has consumed at least one character
    case 'mstart': return pos > 0 && (input[pos - 1] === 10 || input[pos - 1] === 13);
    case 'wordb': return wordAt(pos - 1) !== wordAt(pos);
    case 'nwordb': return wordAt(pos - 1) === wordAt(pos);
    case 'behind': { const after = pos > 0 && node.m[input[pos - 1]] === 1; return node.neg ? !after : after; }
    default: return guardValue;
  }
}

/** Every set mask appearing in the continuation, for choosing probe characters that matter to it. */
function alphabetOf(nodes, out = new Set()) {
  for (const n of nodes) {
    charge();
    if (n.t === 'set') { for (let c = 0; c < SIZE; c += 1) if (n.m[c]) out.add(c); }
    else if (n.t === 'q') alphabetOf([n.node], out);
    else if (n.t === 'group' || n.t === 'look') n.alts.forEach((seq) => alphabetOf(seq, out));
    else if (n.t === 'bref') { const t = refTarget(n); if (t) alphabetOf([t], out); }
  }
  return out;
}

/**
 * Matches however the input looks: a repeat that may take zero iterations, or a group with a branch made only of
 * such items. Conservative: `false` means "not known to always match", never "can fail".
 */
function alwaysMatches(node) {
  if (node._am !== undefined) return node._am;
  let r = false;
  if (node.t === 'q') r = node.min === 0 || alwaysMatches(node.node);
  else if (node.t === 'group') r = node.alts.some((seq) => seq.every(alwaysMatches));
  node._am = r;
  return r;
}

// ---- the symbolic input is DERIVED from the pattern, never from a list of characters ----
// Two characters are interchangeable to a pattern when every set in it (and word-ness and line breaks, which the
// assertions read) treats them alike. The ASCII alphabet is partitioned into those classes and ONE representative
// (the lowest code) of each class is a probe symbol: finite, small and exact for set-based reasoning. A repeat is
// probed with a run of each class its body can consume, and the failing symbol after it is a class the continuation
// does not accept (or the end of input), so no letter, digit or punctuation mark is special.
const WORD_MASK = mask(isWord);
const BREAK_MASK = mask((c) => c === 10 || c === 13);

/** Every set mask appearing in `nodes`, deduplicated by content. */
function collectMasks(nodes, out) {
  for (const n of nodes) {
    charge();
    if (n.t === 'set' || (n.t === 'empty' && n.m)) out.push(n.m); // a modelled lookbehind's set splits the alphabet too
    else if (n.t === 'q') collectMasks([n.node], out);
    else if (n.t === 'group' || n.t === 'look') n.alts.forEach((seq) => collectMasks(seq, out));
    else if (n.t === 'bref') { const t = refTarget(n); if (t) collectMasks([t], out); }
  }
  return out;
}

/** One representative code per class of the alphabet (ASCII and the non-ASCII categories) induced by `masks`, ascending. */
function classRepresentatives(masks) {
  const unique = new Map();
  for (const m of [...masks, WORD_MASK, BREAK_MASK]) {
    if (m._k === undefined) m._k = m.join('');
    if (!unique.has(m._k)) unique.set(m._k, m);
  }
  const list = [...unique.values()];
  charge(1 + ((128 * list.length) >> 6));
  const reps = new Map();
  for (let c = 0; c < SIZE; c += 1) {
    let sig = '';
    for (const m of list) sig += m[c];
    if (!reps.has(sig)) reps.set(sig, c);
  }
  return [...reps.values()];
}

/**
 * @returns {'definite'|'maybe'|null} whether a failing continuation exists for a repeat over `bodyFirst`.
 * `loop` (the repeat itself) enables the two-symbol probe: a body that takes every character on its own
 * (`(\S+\s?)+$`) leaves no single next symbol, yet a run followed by two symbols (`a  `) can still fail.
 */
function continuationFailure(cont, bodyFirst, bodyAll = bodyFirst, bodyAlts = [], loop = null) {
  if (cont.length === 0) return null;
  if (cont.every(alwaysMatches)) return null; // nothing after the repeat can fail, whatever the input
  charge(1 + (cont.length >> 3));
  const masks = collectMasks(cont, [bodyFirst, bodyAll]);
  for (const seq of bodyAlts) collectMasks(seq, masks);
  const reps = classRepresentatives(masks);
  const runs = reps.filter((c) => bodyFirst[c]);
  // the next symbol must be one the repeat cannot take anywhere in its body, or it would simply continue
  // or one that can only START a further iteration (then the iteration needs more and can die there)
  // A symbol the body takes completely on its own (`a` for `a+`) just extends the run: the repeat is maximal, so it is never the next symbol.
  const completes = (c) => bodyAlts.some((seq) => matchSeq(seq, 0, [c], 0, true, (p) => p === 1));
  const nexts = [-1, ...reps.filter((c) => !bodyAll[c] || (bodyFirst[c] && !completes(c)))];
  let maybe = false;
  for (const c of runs) {
    for (const f of nexts) {
      const fails = (guardValue) => {
        charge();
        for (let m = 0; m < PROBE_RUN; m += 1) {
          const input = Array(m + 1).fill(c); // the repeat's last character, then m given-back ones
          if (f >= 0) input.push(f);
          if (matchTop(cont, 0, input, 1, guardValue, new Set())) return false;
        }
        return true;
      };
      if (fails(true)) return 'definite';
      if (fails(false)) maybe = true;
    }
  }
  const found = maybe ? 'maybe' : (loop ? pairFailure([loop, ...cont], runs, reps) : null);
  if (found) return found;
  // "cannot fail" is a proof only where the matcher models the tail exactly; anything else is uncertain, never clean
  // one category symbol stands for many code points, so a tail set that reads one is not decided exactly (review a1505c4f, B1)
  if (collectMasks(cont, []).some(readsOther)) return 'maybe';
  const mixed = bodyAll.some((v, c) => v && wordOf(c)) && bodyAll.some((v, c) => v && !wordOf(c));
  // a non-ASCII body character's word-ness is unknown where \b is Unicode-aware (B2)
  const wordsUnknown = mode.unicodeWords && collectMasks(bodyAlts.flat(), [bodyAll]).some(readsOther);
  return cont.every((n) => exactOn(n, mixed || wordsUnknown)) ? null : 'maybe';
}

/**
 * Does the matcher decide `node` exactly on the probes (runs of one class, then one or two symbols)? A back-reference
 * is matched as its group's character set, not as equality: exact only when every set in the group is ONE character
 * (`(a+)+\1`), since one probe symbol stands for every character of its class; a word boundary after a run that mixes word and non-word
 * characters depends on how they alternate (`(.+)+\B` on `a!a!a`); a lookaround wider than one character, or a guard,
 * is not modelled. None of those can prove that the tail cannot fail (review 1fc9597a).
 */
function exactOn(node, mixedRun) {
  switch (node.t) {
    case 'set': return true;
    case 'empty':
      if (node.guard) return false;
      if (node.k === 'wordb' || node.k === 'nwordb') return !mixedRun;
      return ['start', 'end', 'mstart', 'mend', 'behind'].includes(node.k);
    case 'look': return node.alts.every((seq) => seq.length === 1 && seq[0].t === 'set');
    case 'q': return exactOn(node.node, mixedRun);
    case 'group': return node.alts.every((seq) => seq.every((n) => exactOn(n, mixedRun)));
    case 'bref': {
      if (mode.python) return false; // Python: a group that took no part fails the reference instead of matching empty (B3)
      const t = refTarget(node);
      return t !== null && oneCharacterSets(t);
    }
    default: return false;
  }
}

function oneCharacterSets(node) {
  if (node.t === 'set') return !NON_ASCII.some((c) => node.m[c]) && node.m.reduce((a, v) => a + v, 0) === 1;
  if (node.t === 'q') return oneCharacterSets(node.node);
  if (node.t === 'group') return node.alts.every((seq) => seq.every(oneCharacterSets));
  return node.t === 'empty' && node.guard !== true;
}

/** Does the repeat AND its continuation fail on a run of `c` followed by two symbols, for some c, f, g? */
function pairFailure(whole, runs, reps) {
  let maybe = false;
  for (const c of runs) {
    for (const f of reps) {
      for (const g of [-1, ...reps]) {
        const input = g >= 0 ? [c, c, f, g] : [c, c, f];
        const fails = (guardValue) => { charge(); return !matchTop(whole, 0, input, 0, guardValue, new Set()); };
        if (fails(true)) return 'definite';
        if (fails(false)) maybe = true;
      }
    }
  }
  return maybe ? 'maybe' : null;
}

module.exports = { setMode, continuationFailure, alphabetOf, alwaysMatches, classRepresentatives, collectMasks };
