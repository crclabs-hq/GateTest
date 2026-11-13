'use strict';
/**
 * "Can the continuation fail?" for the redos analysis: a small backtracking matcher over the regex AST
 * (src/core/regex-ast.js) run on symbolic inputs. See regex-ambiguity.js for how the verdict is used.
 */
const { isWord, refTarget, charge } = require('./regex-ast');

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

function assertionHolds(node, input, pos, guardValue) {
  if (node.guard) return guardValue;
  const wordAt = (i) => i >= 0 && i < input.length && isWord(input[i]);
  switch (node.k) {
    case 'end': return pos === input.length;
    case 'mend': return pos === input.length || input[pos] === 10 || input[pos] === 13;
    case 'start': return false; // the repeat has consumed at least one character
    case 'mstart': return pos > 0 && (input[pos - 1] === 10 || input[pos - 1] === 13);
    case 'wordb': return wordAt(pos - 1) !== wordAt(pos);
    case 'nwordb': return wordAt(pos - 1) === wordAt(pos);
    default: return guardValue;
  }
}

/** Every set mask appearing in the continuation, for choosing probe characters that matter to it. */
function alphabetOf(nodes, out = new Set()) {
  for (const n of nodes) {
    charge();
    if (n.t === 'set') { for (let c = 0; c < 128; c += 1) if (n.m[c]) out.add(c); }
    else if (n.t === 'q') alphabetOf([n.node], out);
    else if (n.t === 'group' || n.t === 'look') n.alts.forEach((seq) => alphabetOf(seq, out));
    else if (n.t === 'bref') { const t = refTarget(n); if (t) alphabetOf([t], out); }
  }
  return out;
}

const PROBE_BASE = [97, 48, 32, 65, 95, 45, 44, 46, 33, 10, 120, 98, 34, 39];

/** @returns {'definite'|'maybe'|null} whether a failing continuation exists for a repeat over `bodyFirst`. */
function continuationFailure(cont, bodyFirst, bodyAll = bodyFirst, bodyAlts = []) {
  if (cont.length === 0) return null;
  charge(1 + (cont.length >> 3));
  const alphabet = alphabetOf(cont);
  const pool = [...new Set([...PROBE_BASE, ...alphabet])].filter((c) => c < 128);
  const runs = pool.filter((c) => bodyFirst[c]).slice(0, 12);
  // the next symbol must be one the repeat cannot take anywhere in its body, or it would simply continue
  // or one that can only START a further iteration (then the iteration needs more and can die there)
  // A symbol the body takes completely on its own (`a` for `a+`) just extends the run: the repeat is maximal, so it is never the next symbol.
  const completes = (c) => bodyAlts.some((seq) => matchSeq(seq, 0, [c], 0, true, (p) => p === 1));
  const nexts = [-1, ...pool.filter((c) => !bodyAll[c] || (bodyFirst[c] && !completes(c))).slice(0, 18)];
  let maybe = false;
  for (const c of runs) {
    for (const f of nexts) {
      const fails = (guardValue) => {
        charge();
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



module.exports = { continuationFailure, alphabetOf };
