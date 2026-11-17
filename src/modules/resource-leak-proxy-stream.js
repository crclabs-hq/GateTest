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
 * balance, whose functions nest deeper than DEPTH_CAP (resource-leak-proxy-spans.js),
 * or that needs more work than the budget (200 units per character), is returned in `notChecked`, never as a
 * pass; so is one with a response name over NAME_CAP (that response alone is skipped, the rest is judged).
 * Every scan of the text goes through resource-leak-proxy-budget.js, which charges what it reads and throws
 * once the budget is spent (a source test holds every proxy module to it). Bracket pairs, statement starts,
 * reads per name, signals per call and pattern matches are indexed once per function, so no scan re-walks
 * the text per guard, per read or per response. Suppress with `// gatetest-ok: <rule-name> <reason>` on the
 * line or the line before.
 */

const { maskSource } = require('../core/source-strip');
const B = require('./resource-leak-proxy-budget');
const { streamTruth } = require('./resource-leak-proxy-guard');
const { functionSpans, ownTexts, structure } = require('./resource-leak-proxy-spans');
const { forwardedAfter, EXIT_RE, NAME_CAP } = require('./resource-leak-proxy-forward');
const {
  ID, index, newlineIndex, lineOf, onErrorPath, enclosers, clearsIn,
} = require('./resource-leak-proxy-index');

const FETCHISH = new RegExp(`(?:^|[^\\w$])(${ID}(?:\\s*\\.\\s*${ID})*)\\s*\\(`, 'y');
const FETCH_WORD = /^(?:fetch|upstream)$/i;
const IS_WS = /\s/;

function calleeIsFetch(name, b) {
  const tail = B.split(b, name, '.').pop();
  return B.split(b, tail, /(?=[A-Z])|[_$]/).some((t) => B.test(b, FETCH_WORD, t));
}

// The type annotation is bounded: an unbounded `[^=;]+` rescanned a long object literal from every key (19 s at 700 KB).
// `(?<![\w$])`, not `\b`: `\b` also holds after a `$`, so `a$a$...` restarted the identifier at every `$` (review of 1416a774).
const RESPONSE_RE = new RegExp(`(?<![\\w$])(?:(?:const|let|var)\\s+)?(${ID})\\s*(?::[^=;{}()]{1,200})?=\\s*await\\s+`, 'g');
function responseVars(t, b) {
  const out = [];
  RESPONSE_RE.lastIndex = 0;
  for (let m = B.exec(b, RESPONSE_RE, t); m; m = B.exec(b, RESPONSE_RE, t)) {
    FETCHISH.lastIndex = m.index + m[0].length - 1;
    const c = B.exec(b, FETCHISH, t);
    if (!c || !calleeIsFetch(c[1], b)) continue;
    if (m[1].length > NAME_CAP) out.tooLong = true; // its patterns would be compiled from it: not judged
    else out.push({ name: m[1], id: B.id(b, m[1]), at: m.index, callOpen: FETCHISH.lastIndex - 1 });
  }
  return out;
}
const DECL_RE = new RegExp(`(?:const|let|var)\\s+(${ID})\\s*(?::[^=;{}()]{1,200})?=(?![=>])`, 'g');

/** Local declarations, name id -> [{ at, init }] in source order; the initializer is read from the raw text. */
function declarations(F) {
  const out = new Map();
  DECL_RE.lastIndex = 0;
  for (let m = B.exec(F.budget, DECL_RE, F.own); m; m = B.exec(F.budget, DECL_RE, F.own)) {
    const from = m.index + m[0].length;
    const to = exprEnd(F, from, Math.min(F.own.length, from + 500));
    const k = B.id(F.budget, m[1]);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push({ at: m.index, init: B.slice(F.budget, F.raw, from, to) });
  }
  return out;
}

const CONTINUES = /^\s*(?:[.?:&|+\-*/<>=!]|\?\?)/;
/** End of the expression that starts at `from`: a depth-0 `;` or `,`, a closer, or a line end not continued by an operator. */
function exprEnd(F, from, cap) {
  const { own, S } = F;
  B.charge(F.budget, cap - from + 1);
  let seen = false; // a non-space character since `from` (what own.slice(from, i).trim() asked, per newline)
  for (let i = from; i < cap; i += 1) {
    const c = own[i];
    if ((c === '(' || c === '[' || c === '{') && S.pair[i] > i) { i = S.pair[i]; seen = true; continue; }
    if (c === ';' || c === ',' || c === ')' || c === ']' || c === '}') return i;
    if (c === '\n' && seen && !B.test(F.budget, CONTINUES, B.slice(F.budget, own, i + 1, i + 40))) return i;
    if (!IS_WS.test(own[i])) seen = true;
  }
  return cap;
}

function envFor(F, v, at) {
  return {
    resp: v,
    budget: F.budget,
    memo: new Map(),
    usedDecl: false,
    decl(name) {
      const list = F.decls.get(B.id(F.budget, name));
      if (!list) return null;
      this.usedDecl = true;
      // The last declaration before `at` (the list is in source order).
      let lo = 0;
      let hi = list.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].at < at) lo = mid + 1; else hi = mid; }
      B.charge(F.budget, 32 - Math.clz32(list.length) + 1);
      return lo > 0 ? list[lo - 1] : null;
    },
  };
}

const STOP_BACK = new Set([';', '{', '}', ',', '?', ':']);
const RETURN_END = /\breturn$/;
/** Start of the operand expression that ends just before `pos`, walking back over balanced brackets. */
function exprStartBefore(F, pos, limit) {
  const { own, S } = F;
  let i = pos - 1;
  let at = -1;
  let steps = 1; // a bracket pair is stepped over in one
  for (; i >= limit; i -= 1, steps += 1) {
    const c = own[i];
    if ((c === ')' || c === ']' || c === '}') && S.pair[i] >= 0 && S.pair[i] < i) { i = S.pair[i]; continue; }
    if (c === '(' || c === '[' || STOP_BACK.has(c)) break;
    if (c === '=' && !/[=!<>]/.test(own[i - 1] || '') && !/[=>]/.test(own[i + 1] || '')) break;
    if (c === 'n' && B.test(F.budget, RETURN_END, B.slice(F.budget, own, Math.max(limit, i - 6), i + 1)) && !/[\w$]/.test(own[i + 1] || '')) { at = i + 1; break; }
  }
  B.charge(F.budget, steps);
  return at >= 0 ? at : i + 1;
}

/**
 * Statement-level guards around the read at `at`: `cond && await r.x()`, `cond ? await r.x() : y`,
 * `cond ? y : await r.x()`. Returns the guard verdict, or null when the read is not under one.
 */
function inlineGuard(F, stmtStart, at, env) {
  const { own, S } = F;
  const b = F.budget;
  let i = at - 1;
  while (i >= stmtStart && /\s/.test(own[i])) i -= 1;
  B.charge(b, at - i);
  if (own[i] === '&' && own[i - 1] === '&') {
    const s = exprStartBefore(F, i - 1, stmtStart);
    return streamTruth(B.slice(b, F.raw, s, i - 1), env) === false;
  }
  if (own[i] === '?' && own[i - 1] !== '?') {
    const s = exprStartBefore(F, i, stmtStart);
    return streamTruth(B.slice(b, F.raw, s, i), env) === false;
  }
  if (own[i] === ':') {
    let j = i - 1;
    let stop = false;
    let steps = 1;
    for (; j >= stmtStart; j -= 1, steps += 1) {
      const c = own[j];
      if ((c === ')' || c === ']' || c === '}') && S.pair[j] >= 0 && S.pair[j] < j) { j = S.pair[j]; continue; }
      if (c === '(' || c === '[' || c === '{' || c === ';' || c === ',') { stop = true; break; }
      if (c === '?' && own[j + 1] !== '.' && own[j + 1] !== '?' && own[j - 1] !== '?') break;
    }
    B.charge(b, steps);
    if (stop || j < stmtStart) return null;
    const s = exprStartBefore(F, j, stmtStart);
    return streamTruth(B.slice(b, F.raw, s, j), env) === true;
  }
  return null;
}

const IS_IDCHAR = /[\w$]/;
/** Length of `if (` at `s` within 8 characters (as /^if\s*\(/ on own.slice(s, s + 8) read it), or 0. */
function ifHead(own, s) {
  if (own[s] !== 'i' || own[s + 1] !== 'f') return 0;
  let k = s + 2;
  while (k < s + 7 && k < own.length && IS_WS.test(own[k])) k += 1;
  return own[k] === '(' && k < s + 8 ? k - s + 1 : 0;
}
/** Length of `else` (after whitespace) at `s` within 40 characters (as /^\s*else(?![\w$])/ on own.slice(s, s + 40)), or 0. */
function elseHead(own, s) {
  const lim = Math.min(own.length, s + 40);
  let k = s;
  while (k < lim && IS_WS.test(own[k])) k += 1;
  if (k + 4 > lim || own[k] !== 'e' || own[k + 1] !== 'l' || own[k + 2] !== 's' || own[k + 3] !== 'e') return 0;
  return k + 4 < lim && IS_IDCHAR.test(own[k + 4]) ? 0 : k + 4 - s;
}
/** [start, end] of the statement at `pos` (a block, an if/else chain, or up to `;`). */
function statementRange(F, pos, depth = 0) {
  const { own, S } = F;
  const b = F.budget;
  let s = pos;
  while (s < own.length && /\s/.test(own[s])) s += 1;
  B.charge(b, s - pos + 1);
  if (own[s] === '{') return [s, S.pair[s] > s ? S.pair[s] : own.length];
  B.charge(b, 8);
  const ifLen = depth < 50 ? ifHead(own, s) : 0;
  if (ifLen) {
    const close = S.pair[s + ifLen - 1];
    if (close < 0) return [s, own.length];
    const cons = statementRange(F, close + 1, depth + 1);
    B.charge(b, 40);
    const el = elseHead(own, cons[1] + 1);
    return el ? [s, statementRange(F, cons[1] + 1 + el, depth + 1)[1]] : [s, cons[1]];
  }
  const semi = S.semi[s];
  return [s, semi < 0 ? own.length : semi];
}

const IF_RE = /(?<![\w$])if\s*\(/g;

/** Every `if (` of the function, once: { open, close, cons, alt }, and whether each branch exits (computed on first use). */
function ifIndex(F) {
  if (F.ifs) return F.ifs;
  const { own, S } = F;
  F.ifs = [];
  IF_RE.lastIndex = 0;
  for (let m = B.exec(F.budget, IF_RE, own); m; m = B.exec(F.budget, IF_RE, own)) {
    const open = m.index + m[0].length - 1;
    F.ifs.push({ at: m.index, open, close: S.pair[open] });
  }
  return F.ifs;
}

function ifShape(F, g) {
  if (g.cons) return g;
  const b = F.budget;
  g.cons = statementRange(F, g.close + 1);
  B.charge(b, 40);
  const el = elseHead(F.own, g.cons[1] + 1);
  g.alt = el ? statementRange(F, g.cons[1] + 1 + el) : null;
  return g;
}

function exits(F, g, which) {
  const key = which === 'cons' ? 'consExits' : 'altExits';
  if (g[key] === undefined) {
    const [a, z] = g[which];
    g[key] = B.test(F.budget, EXIT_RE, B.slice(F.budget, F.own, a, z + 1));
  }
  return g[key];
}

/**
 * The condition of `g` in the stream scenario. A condition that reads no local declaration has the same
 * value at every read, so it is kept per response name (the review shape deepIfGuard re-evaluated each
 * guard per read).
 */
function ifTruth(F, g, vid, env) {
  g.truth ||= new Map();
  if (g.truth.has(vid)) return g.truth.get(vid);
  env.usedDecl = false;
  const t = streamTruth(B.slice(F.budget, F.raw, g.open + 1, g.close), env);
  if (!env.usedDecl) g.truth.set(vid, t);
  return t;
}

/** Is the read at `at` out of reach of a successful event-stream answer? One indexed pass over the ifs between fetch and read. */
function guarded(F, fetchAt, at, v, vid) {
  const env = envFor(F, v, at);
  const stmtStart = F.S.stmt[at];
  if (inlineGuard(F, stmtStart, at, env)) return true;
  const ifs = ifIndex(F);
  let lo = 0;
  let hi = ifs.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (ifs[mid].at < fetchAt) lo = mid + 1; else hi = mid; }
  for (let k = lo; k < ifs.length && ifs[k].at < at; k += 1) {
    B.charge(F.budget, 16);
    const g = ifs[k];
    if (g.close < 0) continue;
    const { cons, alt } = ifShape(F, g);
    const inCons = at > cons[0] && at < cons[1];
    const inAlt = !!alt && at > alt[0] && at < alt[1];
    const after = at > (alt ? alt[1] : cons[1]);
    if (!inCons && !inAlt && !after) continue;
    const t = ifTruth(F, g, vid, env);
    if (inCons && t === false) return true;
    if (inAlt && t === true) return true;
    if (after && t === true && exits(F, g, 'cons')) return true;
    if (after && t === false && alt && exits(F, g, 'alt')) return true;
  }
  return false;
}

/**
 * Reads of `v` or of a clone of `v`, in source order: built once per name (review of c6daa6da: rebuilt and
 * sorted per response, 1.28 MB took 13.4 s), and entered by binary search at the response.
 */
function readsOf(F, vid) {
  F.readsBy ||= new Map();
  if (!F.readsBy.has(vid)) {
    const ix = index(F);
    const names = new Map([[vid, true]]);
    (ix.clones().get(vid) || []).forEach((c) => names.set(c, true));
    const all = [];
    names.forEach((_, n) => (ix.reads().get(n) || []).forEach((r) => all.push(r)));
    B.charge(F.budget, all.length * 4 + names.size + 1);
    F.readsBy.set(vid, all.sort((x, y) => x.index - y.index));
  }
  return F.readsBy.get(vid);
}

/** The ids of the buffered values read from name `nid`, one Set per name. */
function bufsOf(F, nid) {
  F.bufsBy ||= new Map();
  if (!F.bufsBy.has(nid)) { const ids = new Set(); (index(F).bufs().get(nid) || []).forEach((k) => ids.add(k)); F.bufsBy.set(nid, ids); }
  return F.bufsBy.get(nid);
}

function bufferingFindings(F, vars) {
  const hits = [];
  for (let i = 0; i < vars.length; i += 1) {
    const { name: v, id: vid, at } = vars[i];
    const reads = readsOf(F, vid);
    let lo = 0;
    let hi = reads.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (reads[mid].index < at) lo = mid + 1; else hi = mid; }
    B.charge(F.budget, 32 - Math.clz32(reads.length) + 1);
    for (let k = lo; k < reads.length; k += 1) {
      const m = reads[k];
      if (guarded(F, at, m.index, v, vid)) continue;
      if (!forwardedAfter(F, m.index, v, vid, m.json, m.id, bufsOf(F, m.id))) continue;
      hits.push(m.index);
      break;
    }
  }
  return hits;
}

const SIGNAL_RE = /\bsignal\b\s*(:|(?=[,}]))/g;
/**
 * Expression text of `signal` in the fetch options of the call whose `(` is at `open`, or ''. The signal
 * keys of the function are found once, and each value's end once (review of c6daa6da: nested or unclosed
 * fetch calls re-scanned every later call's arguments, 14 s at 2 MB). A value read to the function's end
 * is cut at this call's `)`, which is where a scan of this call's arguments alone would have stopped.
 */
function signalExpr(F, open) {
  const { own, S } = F;
  const b = F.budget;
  if (!F.signals) {
    F.signals = [];
    SIGNAL_RE.lastIndex = 0;
    for (let m = B.exec(b, SIGNAL_RE, own); m; m = B.exec(b, SIGNAL_RE, own)) F.signals.push({ at: m.index, valueAt: m[1] ? m.index + m[0].length : -1 });
  }
  const close = S.pair[open];
  const hiEnd = close < 0 ? own.length : close;
  const list = F.signals;
  let lo = 0;
  let hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].at < open + 1) lo = mid + 1; else hi = mid; }
  B.charge(b, 32 - Math.clz32(list.length) + 1);
  const sig = list[lo];
  if (!sig || sig.at >= hiEnd) return '';
  if (sig.valueAt < 0) return 'signal';
  if (sig.stop === undefined) {
    let d = 0;
    let i = sig.valueAt;
    for (; i < own.length; i += 1) {
      const c = own[i];
      if (c === '(' || c === '[' || c === '{') d += 1;
      else if ((c === ')' || c === ']' || c === '}') && (d -= 1) < 0) break;
      else if (c === ',' && d === 0) break;
    }
    B.charge(b, i - sig.valueAt + 1);
    sig.stop = i;
  }
  return B.slice(b, own, sig.valueAt, Math.min(sig.stop, hiEnd));
}

function timerUncleared(F, full, ctl) {
  const timer = index(F).timers().get(ctl);
  if (!timer) return false;
  if (!timer.id) return true;
  if (timer.checked !== undefined) return timer.checked;
  timer.checked = true;
  if (!F.fullEncl) { F.fullEncl = enclosers(full, F.budget); F.fullMemo = new Int8Array(full.length + 1); }
  const clears = clearsIn(F, full).get(timer.id) || [];
  for (let i = 0; i < clears.length && timer.checked; i += 1) if (!onErrorPath(full, clears[i], F.fullEncl, F.budget, F.fullMemo)) timer.checked = false;
  return timer.checked;
}

const LOOP_RE = /(?<![\w$])(?:while|for)\s*\(/g;
const READ_CALL = /\.read\s*\(/;
const WRITE_CALL = /\b(?:write|enqueue|send)\s*\(/;
/**
 * A reader loop streams onward only when the loop body itself writes, enqueues or sends each chunk. A loop
 * whose body lies inside a body already read is skipped: that body held no write (or no read), so neither
 * does any part of it. Nested loops then cost their outermost body once (review of 1416a774).
 */
function readerLoopForwards(F) {
  const { own, S } = F;
  const b = F.budget;
  let outer = [-1, -1];
  LOOP_RE.lastIndex = 0;
  for (let m = B.exec(b, LOOP_RE, own); m; m = B.exec(b, LOOP_RE, own)) {
    const close = S.pair[m.index + m[0].length - 1];
    if (close < 0) continue;
    const [s, e] = statementRange(F, close + 1);
    if (s >= outer[0] && e <= outer[1]) continue;
    const body = B.slice(b, own, s, e + 1);
    if (B.test(b, READ_CALL, body) && B.test(b, WRITE_CALL, body)) return true;
    if (e > outer[1]) outer = [s, e];
  }
  return false;
}

function streamedOnward(F, r) {
  const { onward, reader } = index(F).streamed();
  if (onward.has(r)) return true;
  if (!reader.has(r)) return false;
  if (F.readerLoop === undefined) F.readerLoop = readerLoopForwards(F);
  return F.readerLoop;
}

const TIMEOUT_CALL = /AbortSignal\s*\.\s*timeout\s*\(/;
const SIGNAL_NAME = /^([A-Za-z_$][\w$]*)(?:\.signal)?$/;
const NEW_CONTROLLER = /new\s+AbortController\b/;
function timeoutFindings(F, full, vars) {
  const hits = [];
  const b = F.budget;
  for (let i = 0; i < vars.length; i += 1) {
    const { id: r, callOpen } = vars[i];
    const expr = B.trim(b, signalExpr(F, callOpen));
    if (!expr || !streamedOnward(F, r)) continue;
    const id = B.exec(b, SIGNAL_NAME, expr);
    let bad = B.test(b, TIMEOUT_CALL, expr);
    if (!bad && id) {
      const nid = B.id(b, id[1]);
      const asg = index(F).assigned().get(nid);
      bad = asg !== undefined && B.test(b, TIMEOUT_CALL, asg);
      if (!bad && asg !== undefined && B.test(b, NEW_CONTROLLER, asg)) bad = timerUncleared(F, full, nid);
    }
    if (bad) hits.push(callOpen);
  }
  return hits;
}

const MENTIONS_FETCH = /\bfetch\w*\s*\(|\bupstream\b/i;
const MENTIONS_BODY = /AbortSignal|AbortController|\.(?:arrayBuffer|text|json|blob|bytes)\s*\(/;
const RULES = {
  'proxy-buffers-upstream-body': 'The upstream body is read to its end and the answer then reuses the upstream status or headers, so a text/event-stream response sends no header until the stream ends. Stream it, or hold the body only for a type and size you have checked first.',
  'fetch-timeout-covers-stream': 'The abort timer set on this fetch stays armed while the response body is streamed onward, so every stream is cut when it fires. Time the wait for headers only (clear the timer once they arrive).',
};
const OK_RE = Object.fromEntries(Object.keys(RULES).map((rule) => [rule, new RegExp(`gatetest-ok:\\s*${rule}\\b`)]));

function scanFile(content, rel, b, findings) {
  if (!B.test(b, MENTIONS_FETCH, content) || !B.test(b, MENTIONS_BODY, content)) return true;
  B.charge(b, content.length + 1);
  const masked = maskSource(content, rel);
  const spans = masked.length === content.length ? functionSpans(masked, b) : null;
  if (!spans) return false;
  const fns = ownTexts(masked, spans, b);
  if (!fns) return false;
  const rawLines = B.split(b, content, /\r?\n/);
  const newlines = newlineIndex(content, b);
  const okMemo = new Map(); // 2 * line + (rule is the timeout rule) -> suppressed
  let judged = true;
  for (let it = fns.next(); !it.done; it = fns.next()) {
    const { span, base, text: own } = it.value;
    const vars = responseVars(own, b);
    if (vars.tooLong) judged = false;
    if (!vars.length) continue;
    const F = { own, raw: B.slice(b, content, base, base + own.length), S: structure(own, b), budget: b };
    F.decls = declarations(F);
    const full = B.slice(b, masked, base, span[1]);
    const ok = (rule, l) => {
      const key = 2 * l + (rule === 'fetch-timeout-covers-stream' ? 1 : 0);
      if (!okMemo.has(key)) okMemo.set(key, B.test(b, OK_RE[rule], rawLines[l - 1] || ''));
      return okMemo.get(key);
    };
    const add = (rule, at) => {
      const line = lineOf(newlines, base + at);
      if (!ok(rule, line) && !ok(rule, line - 1)) findings.push({ rule, line, message: RULES[rule] });
    };
    bufferingFindings(F, vars).forEach((at) => add('proxy-buffers-upstream-body', at));
    timeoutFindings(F, full, vars).forEach((at) => add('fetch-timeout-covers-stream', at));
  }
  return judged;
}

/** @returns {{ findings: {rule:string,line:number,message:string}[], notChecked: boolean }} */
function scanProxyStream(content, rel) {
  const b = B.newBudget(content.length);
  const findings = [];
  try {
    return scanFile(content, rel, b, findings) ? { findings, notChecked: false } : { findings, notChecked: true };
  } catch (err) {
    if (err instanceof B.BudgetSpent) return { findings, notChecked: true };
    throw err;
  }
}

module.exports = { scanProxyStream };
