'use strict';
/**
 * Per-function indexes for the proxy-stream rules (resource-leak-proxy-stream.js). Review of 3b73b423:
 * each upstream response re-scanned its whole function for its clones, reads, buffered values, streaming,
 * signal assignment and timers, outside the budget, so thousands of responses in one function were
 * quadratic (400 KB took 11.5 s). Each lookup here is one pass per function into a name index, charged to
 * the function's budget (`F.budget`), built on first use. Names are matched whole.
 */

const READS = 'arrayBuffer|text|json|blob|bytes';
const ID = '[A-Za-z_$][\\w$]*';
const RESP = '(?:Next)?Response';

/** Offsets of every newline in `src`; `lineOf` then answers by binary search instead of re-splitting the prefix per finding. */
function newlineIndex(src) {
  const at = [];
  for (let i = src.indexOf('\n'); i >= 0; i = src.indexOf('\n', i + 1)) at.push(i);
  return at;
}
/** 1-based line of offset `idx`: one more than the newlines before it. */
function lineOf(newlines, idx) {
  let lo = 0;
  let hi = newlines.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (newlines[mid] < idx) lo = mid + 1; else hi = mid; }
  return lo + 1;
}

/** name -> [values] for every `re` match (name in group `key`, value from `val(m)`), in source order: one pass. */
function groupBy(F, re, key, val) {
  const out = new Map();
  F.budget.n -= F.own.length;
  re.lastIndex = 0;
  for (let m = re.exec(F.own); m; m = re.exec(F.own)) {
    if (!out.has(m[key])) out.set(m[key], []);
    out.get(m[key]).push(val(m));
  }
  return out;
}

const CLONE_RE = new RegExp(`(?:const|let|var)\\s+(${ID})\\s*=\\s*(${ID})\\.clone\\s*\\(\\s*\\)`, 'g');
const READ_RE = new RegExp(`\\bawait\\s+(${ID})\\.(${READS})\\s*\\(`, 'g');
const BUF_RE = new RegExp(`(?:const|let|var)\\s+(${ID})\\s*=\\s*await\\s+(${ID})\\.(?:${READS})`, 'g');

/**
 * Per-function indexes, each built in one pass on first use: what used to be a whole-function regex per
 * upstream response (its clones, its reads, the values read from each, ...) is a lookup. A function with
 * thousands of responses re-walked itself once per response (review of 3b73b423: 400 KB took 11.5 s,
 * outside the budget). Names are matched whole, as the per-name patterns did.
 */
function index(F) {
  if (F.ix) return F.ix;
  const lazy = (build) => { let v; return () => (v === undefined ? (v = build()) : v); };
  F.ix = {
    clones: lazy(() => groupBy(F, CLONE_RE, 2, (m) => m[1])),
    reads: lazy(() => groupBy(F, READ_RE, 1, (m) => ({ index: m.index, name: m[1], kind: m[2] }))),
    bufs: lazy(() => groupBy(F, BUF_RE, 2, (m) => m[1])),
    streamed: lazy(() => streamedNames(F)),
    assigned: lazy(() => assignments(F)),
    timers: lazy(() => timerIndex(F)),
  };
  return F.ix;
}

const ERROR_PATH_RE = /(?:\bcatch\s*(?:\([^()]*\))?|\.catch\s*\(\s*(?:\([^()]*\)|[\w$]+)\s*=>)\s*$/;
/**
 * encl[i]: the innermost bracket opened before offset i and not closed before it, or -1. One pass with a
 * stack; a closer with nothing open is ignored, as the backward depth count it replaces ignored it.
 */
function enclosers(t) {
  const encl = new Int32Array(t.length + 1);
  const stack = [];
  for (let i = 0; i <= t.length; i += 1) {
    encl[i] = stack.length ? stack[stack.length - 1] : -1;
    const c = t[i];
    if (c === '(' || c === '[' || c === '{') stack.push(i);
    else if ((c === ')' || c === ']' || c === '}') && stack.length) stack.pop();
  }
  return encl;
}

/**
 * Is offset `at` of `t` inside a catch block or a .catch handler (an error path only)? Walks the enclosing
 * brackets outward. `memo` (an Int8Array over `t`: 1 error path, 2 not) keeps the verdict of every bracket
 * walked, so a second walk stops at the first bracket already judged: many clears under one deep chain cost
 * the chain once (review of 9391bebb: 410 KB took 10.4 s). Stops, without a verdict kept, once the budget is spent.
 */
function onErrorPath(t, at, encl = enclosers(t), budget = { n: Infinity }, memo = null) {
  const walked = [];
  let verdict = false;
  for (let i = encl[at]; i >= 0; i = encl[i]) {
    if (memo && memo[i]) { verdict = memo[i] === 1; break; }
    if (budget.n < 0) return false;
    budget.n -= 120;
    walked.push(i);
    const c = t[i];
    const head = t.slice(Math.max(0, i - 120), i);
    if (c === '{' && ERROR_PATH_RE.test(head)) { verdict = true; break; }
    if (c === '(' && /\.catch\s*$/.test(head)) { verdict = true; break; }
    if (c === '{' && /\b(?:function\b[^{]*|=>\s*)$/.test(head)) break;
  }
  if (memo) for (const i of walked) memo[i] = verdict ? 1 : 2;
  return verdict;
}

const TIMER_RE = new RegExp(`(?:(?:const|let|var)\\s+(${ID})\\s*=\\s*)?setTimeout\\s*\\(`, 'g');
const ABORT_RE = new RegExp(`(?<![\\w$])(${ID})\\.abort\\b`, 'g');
const CLEAR_RE = new RegExp(`clearTimeout\\s*\\(\\s*(${ID})(?![\\w$])`, 'g');

/** controller name -> the first setTimeout whose callback aborts it ({ name } of the timer variable, or none). */
function timerIndex(F) {
  const { own, S } = F;
  const firstFor = new Map();
  TIMER_RE.lastIndex = 0;
  for (let m = TIMER_RE.exec(own); m; m = TIMER_RE.exec(own)) {
    const open = m.index + m[0].length - 1;
    const close = S.pair[open];
    if (close < 0) continue;
    const args = own.slice(open, close);
    F.budget.n -= args.length;
    ABORT_RE.lastIndex = 0;
    for (let a = ABORT_RE.exec(args); a; a = ABORT_RE.exec(args)) if (!firstFor.has(a[1])) firstFor.set(a[1], { name: m[1] });
  }
  return firstFor;
}

/** timer name -> offsets of its clearTimeout calls in `full`, one pass per function. */
function clearsIn(F, full) {
  if (F.clears) return F.clears;
  F.budget.n -= full.length;
  F.clears = new Map();
  CLEAR_RE.lastIndex = 0;
  for (let c = CLEAR_RE.exec(full); c; c = CLEAR_RE.exec(full)) {
    if (!F.clears.has(c[1])) F.clears.set(c[1], []);
    F.clears.get(c[1]).push(c.index);
  }
  return F.clears;
}

// The body handed onward as a stream, the response's name in group 1 of each pattern.
const STREAM_RES = [
  new RegExp(`\\bnew\\s+${RESP}\\s*\\(\\s*(${ID})\\.body\\b`, 'g'),
  new RegExp(`(?<![\\w$])(${ID})\\.body\\??\\.pipeTo\\s*\\(`, 'g'),
  new RegExp(`\\breturn\\s+(?:await\\s+)?(${ID})\\.body\\??\\.pipeThrough\\s*\\(`, 'g'),
  new RegExp(`Readable\\.fromWeb\\s*\\(\\s*(${ID})\\.body`, 'g'),
  new RegExp(`\\.(?:send|write)\\s*\\(\\s*(${ID})\\.body\\b`, 'g'),
];
const READER_RE = new RegExp(`(?<![\\w$])(${ID})\\.body\\??\\.getReader\\s*\\(`, 'g');

/** { onward, reader }: names whose body is streamed onward, and names with a body reader. */
function streamedNames(F) {
  const names = (re) => new Set(groupBy(F, re, 1, () => true).keys());
  const onward = new Set();
  for (const re of STREAM_RES) for (const n of names(re)) onward.add(n);
  return { onward, reader: names(READER_RE) };
}

/** name -> the value of its first `name = value;` (up to 500 characters), as the per-name pattern found it. */
const ASSIGN_RE = new RegExp(`(?<![\\w$])(${ID})\\s*=\\s*([^;]{1,500});`, 'g');
function assignments(F) {
  const out = new Map();
  const { own } = F;
  ASSIGN_RE.lastIndex = 0;
  for (let m = ASSIGN_RE.exec(own); m; m = ASSIGN_RE.exec(own)) {
    F.budget.n -= m[0].length;
    if (!out.has(m[1])) out.set(m[1], m[2]);
    ASSIGN_RE.lastIndex = m.index + m[1].length; // an assignment inside this one's value is still seen
  }
  return out;
}

module.exports = { ID, READS, RESP, index, newlineIndex, lineOf, onErrorPath, enclosers, clearsIn };
