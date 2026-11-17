/**
 * Proxy-stream rules for the resourceLeak module (issue 21430, items 1 and 2).
 *
 *   resource-leak:proxy-buffers-upstream-body
 *     A function awaits an upstream fetch, reads the WHOLE body
 *     (arrayBuffer/text/json/blob/bytes) and answers with the upstream's
 *     status or headers: a reverse proxy. A text/event-stream answer then
 *     sends no header until the stream ends and the front door gives up.
 *     Quiet when no successful text/event-stream answer can reach the read:
 *     every guard on the path is EVALUATED for that answer (ok, status 200,
 *     content-type text/event-stream, no content-length; see
 *     resource-leak-proxy-guard.js), so a test that merely mentions a type or
 *     a length, or points the wrong way, protects nothing. Quiet too when the
 *     body only goes into the function's own answer (the upstream status is
 *     not in that answer's init), or a JSON read is re-encoded. A clone read
 *     that is awaited before the answer holds the headers back like any other.
 *
 *   resource-leak:fetch-timeout-covers-stream
 *     fetch(url, { signal: AbortSignal.timeout(n) }) (or a controller whose
 *     timer is never cleared) whose response body is handed onward as a
 *     stream: the signal stays armed for the body, so every stream is cut at
 *     n. Quiet when the body is read in place (a reader loop that only
 *     accumulates), or the timer is cleared on the success path.
 *
 * TypeScript has no parser in this repo (acorn reads JS only, no new
 * dependency), so both rules work on masked text (src/core/source-strip.js)
 * and function spans found by brace matching. A file whose braces do not
 * balance, or that needs more work than the budget (200 units per character),
 * is returned in `notChecked`, never as a pass. Bracket pairs are computed
 * once per function, so no scan re-walks the text per guard or per read.
 * Suppress with `// gatetest-ok: <rule-name> <reason>` on the line or the
 * line before.
 */

const { maskSource } = require('../core/source-strip');
const { streamTruth } = require('./resource-leak-proxy-guard');

const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'else', 'return', 'typeof', 'new']);
const READS = 'arrayBuffer|text|json|blob|bytes';
const ID = '[A-Za-z_$][\\w$]*';
const FETCHISH = new RegExp(`(?:^|[^\\w$])(${ID}(?:\\s*\\.\\s*${ID})*)\\s*\\(`, 'y');

function isFunctionPrefix(prefix) {
  const p = prefix.trim();
  if (/=>$/.test(p)) return true;
  const ann = /\)\s*:\s*[^(){};]+$/.exec(p);
  const end = ann ? ann.index : (p.endsWith(')') ? p.length - 1 : -1);
  if (end < 0) return false;
  let d = 0;
  let open = -1;
  for (let i = end; i >= 0; i -= 1) {
    if (p[i] === ')') d += 1;
    else if (p[i] === '(' && (d -= 1) === 0) { open = i; break; }
  }
  if (open < 0) return true;
  const before = p.slice(0, open).replace(/<[^<>]*>\s*$/, '').trimEnd();
  const m = new RegExp(`(${ID})$`).exec(before);
  return !!m && !KEYWORDS.has(m[1]);
}

function functionSpans(m) {
  const spans = [];
  const stack = [];
  let last = -1;
  for (let i = 0; i < m.length; i += 1) {
    const ch = m[i];
    if (ch === ';' || ch === '}' || ch === '{') {
      if (ch === '}') {
        const top = stack.pop();
        if (top === undefined) return null;
        if (top.fn) spans.push([top.open, i]);
      } else if (ch === '{') {
        const prefix = m.slice(Math.max(last + 1, i - 600), i);
        stack.push({ open: i, fn: isFunctionPrefix(prefix) });
      }
      last = i;
    }
  }
  return stack.length ? null : spans;
}

/**
 * The function's own text with every nested function span blanked (newlines kept). Built from its
 * direct children only, so the cost is the span's length, not the number of spans in the file.
 */
function ownTexts(m, spans) {
  const sorted = spans.map((s, i) => ({ s, i, kids: [] })).sort((a, b) => a.s[0] - b.s[0]);
  const stack = [];
  for (const node of sorted) {
    while (stack.length && stack[stack.length - 1].s[1] < node.s[0]) stack.pop();
    if (stack.length) stack[stack.length - 1].kids.push(node.s);
    stack.push(node);
  }
  return sorted.map((node) => {
    const base = node.s[0] + 1;
    let out = '';
    let at = base;
    for (const k of node.kids) { out += m.slice(at, k[0]) + m.slice(k[0], k[1] + 1).replace(/[^\n]/g, ' '); at = k[1] + 1; }
    return { span: node.s, base, text: out + m.slice(at, node.s[1]) };
  });
}

/** Bracket pairs of one function's masked text, and the innermost open brace before every offset. */
function structure(t) {
  const pair = new Int32Array(t.length).fill(-1);
  const brace = new Int32Array(t.length + 1).fill(-1);
  const stack = [];
  const braces = [];
  const OPEN = { ')': '(', ']': '[', '}': '{' };
  for (let i = 0; i < t.length; i += 1) {
    brace[i] = braces.length ? braces[braces.length - 1] : -1;
    const c = t[i];
    if (c === '(' || c === '[' || c === '{') { stack.push(i); if (c === '{') braces.push(i); }
    else if (OPEN[c] && stack.length && t[stack[stack.length - 1]] === OPEN[c]) {
      const o = stack.pop();
      pair[o] = i; pair[i] = o;
      if (c === '}') braces.pop();
    }
  }
  brace[t.length] = braces.length ? braces[braces.length - 1] : -1;
  return { pair, brace };
}

function calleeIsFetch(name) {
  const tail = name.split('.').pop();
  return tail.split(/(?=[A-Z])|[_$]/).some((t) => /^(?:fetch|upstream)$/i.test(t));
}

const esc = (v) => v.replace(/\$/g, '\\$');

function responseVars(t) {
  const out = [];
  // The type annotation is bounded: an unbounded `[^=;]+` rescanned a long object literal from every key (19 s at 700 KB).
  const re = new RegExp(`\\b(?:(?:const|let|var)\\s+)?(${ID})\\s*(?::[^=;{}()]{1,200})?=\\s*await\\s+`, 'g');
  let m;
  while ((m = re.exec(t))) {
    FETCHISH.lastIndex = m.index + m[0].length - 1;
    const c = FETCHISH.exec(t);
    if (c && calleeIsFetch(c[1])) out.push({ name: m[1], at: m.index, callOpen: FETCHISH.lastIndex - 1 });
  }
  return out;
}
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

const RESP = '(?:Next)?Response';
const DECL_RE = new RegExp(`(?:const|let|var)\\s+(${ID})\\s*(?::[^=;{}()]{1,200})?=(?![=>])`, 'g');

/** Local declarations, name -> [{ at, init }] in source order; the initializer is read from the raw text. */
function declarations(F) {
  const out = new Map();
  DECL_RE.lastIndex = 0;
  for (let m = DECL_RE.exec(F.own); m; m = DECL_RE.exec(F.own)) {
    const from = m.index + m[0].length;
    const to = exprEnd(F, from, Math.min(F.own.length, from + 500));
    if (!out.has(m[1])) out.set(m[1], []);
    out.get(m[1]).push({ at: m.index, init: F.raw.slice(from, to) });
  }
  return out;
}

/** End of the expression that starts at `from`: a depth-0 `;` or `,`, a closer, or a line end not continued by an operator. */
function exprEnd(F, from, cap) {
  const { own, S } = F;
  for (let i = from; i < cap; i += 1) {
    const c = own[i];
    if ((c === '(' || c === '[' || c === '{') && S.pair[i] > i) { i = S.pair[i]; continue; }
    if (c === ';' || c === ',' || c === ')' || c === ']' || c === '}') return i;
    if (c === '\n' && own.slice(from, i).trim() && !/^\s*(?:[.?:&|+\-*/<>=!]|\?\?)/.test(own.slice(i + 1, i + 40))) return i;
  }
  return cap;
}

function envFor(F, v, at) {
  return {
    resp: v,
    decl(name) {
      const list = F.decls.get(name);
      if (!list) return null;
      let best = null;
      for (const d of list) if (d.at < at) best = d;
      return best ? best.init : null;
    },
  };
}

const STOP_BACK = new Set([';', '{', '}', ',', '?', ':']);
/** Start of the operand expression that ends just before `pos`, walking back over balanced brackets. */
function exprStartBefore(F, pos, limit) {
  const { own, S } = F;
  let i = pos - 1;
  for (; i >= limit; i -= 1) {
    const c = own[i];
    if ((c === ')' || c === ']' || c === '}') && S.pair[i] >= 0 && S.pair[i] < i) { i = S.pair[i]; continue; }
    if (c === '(' || c === '[' || STOP_BACK.has(c)) break;
    if (c === '=' && !/[=!<>]/.test(own[i - 1] || '') && !/[=>]/.test(own[i + 1] || '')) break;
    if (/\breturn$/.test(own.slice(Math.max(limit, i - 6), i + 1)) && !/[\w$]/.test(own[i + 1] || '')) return i + 1;
  }
  return i + 1;
}

/**
 * Statement-level guards around the read at `at`: `cond && await r.x()`, `cond ? await r.x() : y`,
 * `cond ? y : await r.x()`. Returns the guard verdict, or null when the read is not under one.
 */
function inlineGuard(F, stmtStart, at, env) {
  const { own, S } = F;
  let i = at - 1;
  while (i >= stmtStart && /\s/.test(own[i])) i -= 1;
  if (own[i] === '&' && own[i - 1] === '&') {
    const s = exprStartBefore(F, i - 1, stmtStart);
    return streamTruth(F.raw.slice(s, i - 1), env) === false;
  }
  if (own[i] === '?' && own[i - 1] !== '?') {
    const s = exprStartBefore(F, i, stmtStart);
    return streamTruth(F.raw.slice(s, i), env) === false;
  }
  if (own[i] === ':') {
    let j = i - 1;
    for (; j >= stmtStart; j -= 1) {
      const c = own[j];
      if ((c === ')' || c === ']' || c === '}') && S.pair[j] >= 0 && S.pair[j] < j) { j = S.pair[j]; continue; }
      if (c === '(' || c === '[' || c === '{' || c === ';' || c === ',') return null;
      if (c === '?' && own[j + 1] !== '.' && own[j + 1] !== '?' && own[j - 1] !== '?') break;
    }
    if (j < stmtStart) return null;
    const s = exprStartBefore(F, j, stmtStart);
    return streamTruth(F.raw.slice(s, j), env) === true;
  }
  return null;
}

/** [start, end] of the statement at `pos` (a block, an if/else chain, or up to `;`). */
function statementRange(F, pos, depth = 0) {
  const { own, S } = F;
  let s = pos;
  while (s < own.length && /\s/.test(own[s])) s += 1;
  if (own[s] === '{') return [s, S.pair[s] > s ? S.pair[s] : own.length];
  const ifm = depth < 50 ? /^if\s*\(/.exec(own.slice(s, s + 8)) : null;
  if (ifm) {
    const close = S.pair[s + ifm[0].length - 1];
    if (close < 0) return [s, own.length];
    const cons = statementRange(F, close + 1, depth + 1);
    const el = /^\s*else(?![\w$])/.exec(own.slice(cons[1] + 1, cons[1] + 40));
    return el ? [s, statementRange(F, cons[1] + 1 + el[0].length, depth + 1)[1]] : [s, cons[1]];
  }
  const semi = own.indexOf(';', s);
  return [s, semi < 0 ? own.length : semi];
}

const EXIT_RE = /\b(?:return|throw)\b/;
function guarded(F, fetchAt, at, v) {
  const { own } = F;
  const env = envFor(F, v, at);
  const stmtStart = Math.max(own.lastIndexOf(';', at), own.lastIndexOf('{', at), own.lastIndexOf('}', at)) + 1;
  if (inlineGuard(F, stmtStart, at, env)) return true;
  const re = /\bif\s*\(/g;
  re.lastIndex = fetchAt;
  for (let m = re.exec(own); m && m.index < at; m = re.exec(own)) {
    F.budget.n -= 4;
    if (F.budget.n < 0) return true;
    const open = m.index + m[0].length - 1;
    const close = F.S.pair[open];
    if (close < 0) continue;
    const cons = statementRange(F, close + 1);
    const el = /^\s*else(?![\w$])/.exec(own.slice(cons[1] + 1, cons[1] + 40));
    const alt = el ? statementRange(F, cons[1] + 1 + el[0].length) : null;
    const inCons = at > cons[0] && at < cons[1];
    const inAlt = !!alt && at > alt[0] && at < alt[1];
    const after = at > (alt ? alt[1] : cons[1]);
    if (!inCons && !inAlt && !after) continue;
    const t = streamTruth(F.raw.slice(open + 1, close), env);
    if (inCons && t === false) return true;
    if (inAlt && t === true) return true;
    if (after && t === true && EXIT_RE.test(own.slice(cons[0], cons[1] + 1))) return true;
    if (after && t === false && alt && EXIT_RE.test(own.slice(alt[0], alt[1] + 1))) return true;
  }
  return false;
}

/** Arguments of a call whose `(` is at `open`: [first, rest] split at the first depth-0 comma. */
function callArgs(F, open) {
  const { own, S } = F;
  const close = S.pair[open];
  if (close < 0) return null;
  for (let i = open + 1; i < close; i += 1) {
    const c = own[i];
    if ((c === '(' || c === '[' || c === '{') && S.pair[i] > i) { i = S.pair[i]; continue; }
    if (c === ',') return [own.slice(open + 1, i), own.slice(i + 1, close)];
  }
  return [own.slice(open + 1, close), ''];
}

const JSON_REENCODE = /\.json\s*\(|JSON\s*\.\s*stringify\s*\(/;

/** Does own[from, to) answer with upstream `v`'s status or headers? `kind` is the read; `bufs` its values. */
function forwardIn(F, from, to, v, kind, bufs) {
  const seg = F.own.slice(from, to);
  F.budget.n -= seg.length;
  const ve = esc(v);
  const field = new RegExp(`\\b${ve}\\.(?:status|statusText|headers)\\b(?!\\s*\\.\\s*(?:get|has)\\b)`);
  const copy = new RegExp(`(?:new\\s+Headers\\s*\\(\\s*|of\\s+|\\.\\.\\.|Object\\.fromEntries\\s*\\(\\s*)${ve}\\.headers\\b|${ve}\\.headers\\.(?:forEach|entries)`).test(seg);
  const hasBuf = (a) => /\bawait\s/.test(a) || [...bufs].some((b) => new RegExp(`(?<![\\w$.])${esc(b)}(?![\\w$])`).test(a));
  const re = new RegExp(`\\bnew\\s+${RESP}\\s*\\(`, 'g');
  for (let m = re.exec(seg); m; m = re.exec(seg)) {
    const args = callArgs(F, from + m.index + m[0].length - 1);
    if (!args) continue;
    if (kind === 'json' && JSON_REENCODE.test(args[0] + args[1])) continue;
    // Only the init (the second argument) answers with a status or headers; the body may report them as data.
    if (field.test(args[1]) || (copy && /\bheaders\b/.test(args[1])) || args[1].trim() === v) return true;
  }
  if (new RegExp(`\\breturn\\s+(?:await\\s+)?${ve}\\s*[;)}\\n]`).test(seg)) return true;
  const ex = new RegExp(`\\.(?:status|writeHead|setHeader|header|set)\\s*\\(\\s*${ve}\\.(?:status|statusCode|headers)\\b[^;]{0,500}`, 'g');
  for (let m = ex.exec(seg); m; m = ex.exec(seg)) {
    if (hasBuf(m[0]) && !(kind === 'json' && JSON_REENCODE.test(m[0].replace(/^\.\w+\s*\(/, '')))) return true;
  }
  return false;
}

/** Does a path from the read at `at` answer with the upstream? Walks out block by block; stops at the first exit. */
function forwardedAfter(F, at, v, kind, bufs) {
  const { own, S } = F;
  let open = S.brace[at];
  let close = open >= 0 ? S.pair[open] : own.length;
  let from = Math.max(own.lastIndexOf(';', at), own.lastIndexOf('{', at), own.lastIndexOf('}', at)) + 1;
  for (;;) {
    const to = close < 0 ? own.length : close;
    if (forwardIn(F, from, to, v, kind, bufs)) return true;
    if (EXIT_RE.test(own.slice(from, to)) || open < 0 || close < 0 || F.budget.n < 0) return false;
    from = close;
    open = S.brace[open];
    close = open >= 0 ? S.pair[open] : own.length;
  }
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
    readerLoop: lazy(() => readerLoopForwards(F)),
    assigned: lazy(() => assignments(F)),
    timers: lazy(() => timerIndex(F)),
  };
  return F.ix;
}

/** Reads of `v` or of a clone of `v`, in source order. */
function readsOf(F, v) {
  const ix = index(F);
  const names = [v, ...(ix.clones().get(v) || [])];
  const all = [];
  for (const n of new Set(names)) all.push(...(ix.reads().get(n) || []));
  return all.sort((a, b) => a.index - b.index);
}

function bufferingFindings(F, vars) {
  const hits = [];
  for (const { name: v, at } of vars) {
    for (const m of readsOf(F, v)) {
      if (F.budget.n < 0) return hits;
      if (m.index < at || guarded(F, at, m.index, v)) continue;
      const bufs = new Set(index(F).bufs().get(m.name) || []);
      if (!forwardedAfter(F, m.index, v, m.kind, bufs)) continue;
      hits.push(m.index);
      break;
    }
  }
  return hits;
}

/** Expression text of `signal` in a fetch options object, or ''. */
function signalExpr(args) {
  const m = /\bsignal\b\s*(:|(?=[,}]))/.exec(args);
  if (!m) return '';
  if (!m[1]) return 'signal';
  let d = 0;
  for (let i = m.index + m[0].length; i < args.length; i += 1) {
    if ('([{'.includes(args[i])) d += 1;
    else if (')]}'.includes(args[i]) && (d -= 1) < 0) return args.slice(m.index + m[0].length, i);
    else if (args[i] === ',' && d === 0) return args.slice(m.index + m[0].length, i);
  }
  return args.slice(m.index + m[0].length);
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

/** Is offset `at` of `t` inside a catch block or a .catch handler (an error path only)? Walks the enclosing brackets outward. */
function onErrorPath(t, at, encl = enclosers(t), budget = { n: Infinity }) {
  for (let i = encl[at]; i >= 0; i = encl[i]) {
    budget.n -= 120;
    const c = t[i];
    const head = t.slice(Math.max(0, i - 120), i);
    if (c === '{' && ERROR_PATH_RE.test(head)) return true;
    if (c === '(' && /\.catch\s*$/.test(head)) return true;
    if (c === '{' && /\b(?:function\b[^{]*|=>\s*)$/.test(head)) return false;
  }
  return false;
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

function timerUncleared(F, full, ctl) {
  const timer = index(F).timers().get(ctl);
  if (!timer) return false;
  if (!timer.name) return true;
  if (timer.checked !== undefined) return timer.checked;
  timer.checked = true;
  if (!F.fullEncl) { F.budget.n -= full.length; F.fullEncl = enclosers(full); }
  for (const at of clearsIn(F, full).get(timer.name) || []) {
    if (!onErrorPath(full, at, F.fullEncl, F.budget)) { timer.checked = false; break; }
  }
  return timer.checked;
}

/** A reader loop streams onward only when the loop body itself writes, enqueues or sends each chunk. */
function readerLoopForwards(F) {
  const { own, S } = F;
  const re = /\b(?:while|for)\s*\(/g;
  for (let m = re.exec(own); m; m = re.exec(own)) {
    const close = S.pair[m.index + m[0].length - 1];
    if (close < 0) continue;
    const [s, e] = statementRange(F, close + 1);
    const body = own.slice(s, e + 1);
    F.budget.n -= body.length;
    if (/\.read\s*\(/.test(body) && /\b(?:write|enqueue|send)\s*\(/.test(body)) return true;
  }
  return false;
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

function streamedOnward(F, r) {
  const ix = index(F);
  const { onward, reader } = ix.streamed();
  return onward.has(r) || (reader.has(r) && ix.readerLoop());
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

function timeoutFindings(F, full, vars) {
  const hits = [];
  const { own, S } = F;
  for (const { name: r, callOpen } of vars) {
    const close = S.pair[callOpen];
    const expr = signalExpr(own.slice(callOpen + 1, close < 0 ? own.length : close)).trim();
    if (!expr || !streamedOnward(F, r)) continue;
    const timeoutish = (t) => /AbortSignal\s*\.\s*timeout\s*\(/.test(t);
    const id = /^([A-Za-z_$][\w$]*)(?:\.signal)?$/.exec(expr);
    let bad = timeoutish(expr);
    if (!bad && id) {
      const asg = index(F).assigned().get(id[1]);
      bad = asg !== undefined && timeoutish(asg);
      if (!bad && asg !== undefined && /new\s+AbortController\b/.test(asg)) bad = timerUncleared(F, full, id[1]);
    }
    if (bad) hits.push(callOpen);
  }
  return hits;
}

/** @returns {{ findings: {rule:string,line:number,message:string}[], notChecked: boolean }} */
function scanProxyStream(content, rel) {
  if (!/\bfetch\w*\s*\(|\bupstream\b/i.test(content) || !/AbortSignal|AbortController|\.(?:arrayBuffer|text|json|blob|bytes)\s*\(/.test(content)) {
    return { findings: [], notChecked: false };
  }
  const masked = maskSource(content, rel);
  const spans = masked.length === content.length ? functionSpans(masked) : null;
  if (!spans) return { findings: [], notChecked: true };
  const rawLines = content.split(/\r?\n/);
  const newlines = newlineIndex(content);
  const findings = [];
  const budget = { n: 200 * content.length + 1e6 };
  for (const { span, base, text: own } of ownTexts(masked, spans)) {
    budget.n -= own.length;
    if (budget.n < 0) break;
    const vars = responseVars(own);
    if (!vars.length) continue;
    const F = { own, raw: content.slice(base, base + own.length), S: structure(own), budget };
    F.decls = declarations(F);
    const full = masked.slice(base, span[1]);
    const add = (rule, at, message) => {
      const line = lineOf(newlines, base + at);
      const ok = (l) => new RegExp(`gatetest-ok:\\s*${rule}\\b`).test(rawLines[l - 1] || '');
      if (!ok(line) && !ok(line - 1)) findings.push({ rule, line, message });
    };
    for (const at of bufferingFindings(F, vars)) {
      add('proxy-buffers-upstream-body', at, 'The upstream body is read to its end and the answer then reuses the upstream status or headers, so a text/event-stream response sends no header until the stream ends. Stream it, or hold the body only for a type and size you have checked first.');
    }
    for (const at of timeoutFindings(F, full, vars)) {
      add('fetch-timeout-covers-stream', at, 'The abort timer set on this fetch stays armed while the response body is streamed onward, so every stream is cut when it fires. Time the wait for headers only (clear the timer once they arrive).');
    }
  }
  if (budget.n < 0) return { findings, notChecked: true };
  return { findings, notChecked: false };
}

module.exports = { scanProxyStream };
