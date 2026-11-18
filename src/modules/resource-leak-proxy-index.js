'use strict';
/**
 * Per-function indexes for the proxy-stream rules (resource-leak-proxy-stream.js). Review of 3b73b423:
 * each upstream response re-scanned its whole function for its clones, reads, buffered values, streaming,
 * signal assignment and timers, outside the budget, so thousands of responses in one function were
 * quadratic (400 KB took 11.5 s). Each lookup here is one pass per function into a name index, charged to
 * the function's budget (`F.budget`), built on first use. Names are matched whole, and every index is
 * keyed by the name's id (B.id), never by the name: a key built from a long name was hashed per lookup,
 * uncharged (review of 892b13f1).
 */

const B = require('./resource-leak-proxy-budget');

const READS = 'arrayBuffer|text|json|blob|bytes';
const ID = '[A-Za-z_$][\\w$]*';
const RESP = '(?:Next)?Response';

/** Offsets of every newline in `src`; `lineOf` then answers by binary search instead of re-splitting the prefix per finding. */
function newlineIndex(src, b) {
  const at = [];
  for (let i = B.indexOf(b, src, '\n'); i >= 0; i = B.indexOf(b, src, '\n', i + 1)) at.push(i);
  return at;
}
/** 1-based line of offset `idx`: one more than the newlines before it. */
function lineOf(newlines, idx) {
  let lo = 0;
  let hi = newlines.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (newlines[mid] < idx) lo = mid + 1; else hi = mid; }
  return lo + 1;
}

/** name id -> [values] for every `re` match (name in group `key`, value from `val(m, id)`), in source order: one pass. */
function groupBy(F, re, key, val) {
  const out = new Map();
  re.lastIndex = 0;
  for (let m = B.exec(F.budget, re, F.own); m; m = B.exec(F.budget, re, F.own)) {
    const k = B.id(F.budget, m[key]);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(val(m, k));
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
    clones: lazy(() => groupBy(F, CLONE_RE, 2, (m) => B.id(F.budget, m[1]))),
    reads: lazy(() => groupBy(F, READ_RE, 1, (m, k) => ({ index: m.index, id: k, json: m[2] === 'json' ? 1 : 0 }))),
    bufs: lazy(() => groupBy(F, BUF_RE, 2, (m) => B.id(F.budget, m[1]))),
    streamed: lazy(() => streamedNames(F)),
    assigned: lazy(() => assignments(F)),
    timers: lazy(() => timerIndex(F)),
  };
  return F.ix;
}

const CATCH_CALL_RE = /\.catch\s*$/;
const FN_HEAD_RE = /\b(?:function\b[^{]*|=>\s*)$/;
const ERROR_PATH_RE = /(?:\bcatch\s*(?:\([^()]*\))?|\.catch\s*\(\s*(?:\([^()]*\)|[\w$]+)\s*=>)\s*$/;
/**
 * encl[i]: the innermost bracket opened before offset i and not closed before it, or -1. One pass with a
 * stack; a closer with nothing open is ignored, as the backward depth count it replaces ignored it.
 */
function enclosers(t, b) {
  B.charge(b, 2 * t.length + 1);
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
 * the chain once (review of 9391bebb: 410 KB took 10.4 s). Every head it reads is charged to `budget`.
 */
function onErrorPath(t, at, encl, budget, memo = null) {
  const walked = [];
  let verdict = false;
  for (let i = encl[at]; i >= 0; i = encl[i]) {
    if (memo && memo[i]) { verdict = memo[i] === 1; break; }
    walked.push(i);
    const c = t[i];
    const head = B.slice(budget, t, Math.max(0, i - 120), i);
    if (c === '{' && B.test(budget, ERROR_PATH_RE, head)) { verdict = true; break; }
    if (c === '(' && B.test(budget, CATCH_CALL_RE, head)) { verdict = true; break; }
    if (c === '{' && B.test(budget, FN_HEAD_RE, head)) break;
  }
  if (memo) for (let k = 0; k < walked.length; k += 1) memo[walked[k]] = verdict ? 1 : 2;
  return verdict;
}

const TIMER_RE = new RegExp(`(?:(?:const|let|var)\\s+(${ID})\\s*=\\s*)?setTimeout\\s*\\(`, 'g');
const ABORT_RE = new RegExp(`(?<![\\w$])(${ID})\\.abort\\b`, 'g');
const CLEAR_RE = new RegExp(`clearTimeout\\s*\\(\\s*(${ID})(?![\\w$])`, 'g');

/** controller id -> the first setTimeout whose callback aborts it ({ id } of the timer variable, 0 for none). */
function timerIndex(F) {
  const { own, S } = F;
  const firstFor = new Map();
  TIMER_RE.lastIndex = 0;
  for (let m = B.exec(F.budget, TIMER_RE, own); m; m = B.exec(F.budget, TIMER_RE, own)) {
    const open = m.index + m[0].length - 1;
    const close = S.pair[open];
    if (close < 0) continue;
    const args = B.slice(F.budget, own, open, close);
    ABORT_RE.lastIndex = 0;
    for (let a = B.exec(F.budget, ABORT_RE, args); a; a = B.exec(F.budget, ABORT_RE, args)) {
      const ctl = B.id(F.budget, a[1]);
      if (!firstFor.has(ctl)) firstFor.set(ctl, { id: m[1] === undefined ? 0 : B.id(F.budget, m[1]) });
    }
  }
  return firstFor;
}

/** timer id -> offsets of its clearTimeout calls in `full`, one pass per function. */
function clearsIn(F, full) {
  if (F.clears) return F.clears;
  F.clears = new Map();
  CLEAR_RE.lastIndex = 0;
  for (let c = B.exec(F.budget, CLEAR_RE, full); c; c = B.exec(F.budget, CLEAR_RE, full)) {
    const k = B.id(F.budget, c[1]);
    if (!F.clears.has(k)) F.clears.set(k, []);
    F.clears.get(k).push(c.index);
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

/** { onward, reader }: ids of names whose body is streamed onward, and of names with a body reader (Maps of id -> true). */
function streamedNames(F) {
  const onward = new Map();
  for (let i = 0; i < STREAM_RES.length; i += 1) groupBy(F, STREAM_RES[i], 1, () => true).forEach((_, k) => onward.set(k, true));
  return { onward, reader: groupBy(F, READER_RE, 1, () => true) };
}

/** name id -> the value of its first `name = value;` (up to 500 characters), as the per-name pattern found it. */
const ASSIGN_RE = new RegExp(`(?<![\\w$])(${ID})\\s*=\\s*([^;]{1,500});`, 'g');
function assignments(F) {
  const out = new Map();
  const { own } = F;
  ASSIGN_RE.lastIndex = 0;
  for (let m = B.exec(F.budget, ASSIGN_RE, own); m; m = B.exec(F.budget, ASSIGN_RE, own)) {
    const k = B.id(F.budget, m[1]);
    if (!out.has(k)) out.set(k, m[2]);
    ASSIGN_RE.lastIndex = m.index + m[1].length; // an assignment inside this one's value is still seen
  }
  return out;
}

module.exports = { ID, READS, RESP, index, newlineIndex, lineOf, onErrorPath, enclosers, clearsIn };
