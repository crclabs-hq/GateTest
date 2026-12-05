'use strict';
/**
 * Bounded scanning helpers for src/core/webview-rules.js.
 *
 * Every walk over file text spends from one per-file work budget, so a hostile
 * or merely huge file (a megabyte of unclosed `<WebView ` or `onNav=(`) costs a
 * fixed multiple of its length, never its square. When the budget is gone the
 * scan throws BudgetSpent and the caller stops judging that file: findings
 * already made stand, nothing after the cut is reported (not judged).
 */

const IDENT = '[A-Za-z_$][\\w$]*';
const STEPS_PER_CHAR = 60;
const MAX_SPAN = 20000; // longest tag, bracket pair or arrow body we will read

class BudgetSpent extends Error {}

const newBudget = (len) => ({ left: STEPS_PER_CHAR * len + 200000 });

function spend(budget, n) {
  budget.left -= n;
  if (budget.left < 0) throw new BudgetSpent('work budget spent');
}

const skipWs = (t, i) => { let k = i; while (k < t.length && /\s/.test(t[k])) k++; return k; };

/** Index of the bracket closing the one at `openIdx` within MAX_SPAN, or -1. */
function matchForward(text, openIdx, budget) {
  const open = text[openIdx];
  const close = open === '(' ? ')' : open === '{' ? '}' : ']';
  const stop = Math.min(text.length, openIdx + MAX_SPAN);
  let depth = 0;
  for (let i = openIdx; i < stop; i++) {
    const ch = text[i];
    if (ch === open) depth++;
    else if (ch === close) { depth--; if (depth === 0) { spend(budget, i - openIdx); return i; } }
  }
  spend(budget, stop - openIdx);
  return -1;
}

/** Split masked[from,to) at depth-0 commas; returns [start, end) pairs. */
function topLevelPieces(masked, from, to) {
  const out = [];
  let depth = 0;
  let s = from;
  for (let i = from; i < to; i++) {
    const c = masked[i];
    if (c === '{' || c === '(' || c === '[') depth++;
    else if (c === '}' || c === ')' || c === ']') depth--;
    else if (c === ',' && depth === 0) { out.push([s, i]); s = i + 1; }
  }
  out.push([s, to]);
  return out;
}

/** Line number (1-based) of every offset, by binary search over one precomputed index. */
function lineIndex(text) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return (at) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= at) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  };
}

module.exports = { IDENT, MAX_SPAN, BudgetSpent, newBudget, spend, skipWs, matchForward, topLevelPieces, lineIndex };
