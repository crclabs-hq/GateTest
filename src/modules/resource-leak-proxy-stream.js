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
 * or that needs more work than the budget (200 units per character), is
 * returned in `notChecked`, never as a pass. Every loop over reads, guards or
 * clears is charged to the budget and stops once it is spent. Bracket pairs are computed
 * once per function, so no scan re-walks the text per guard or per read.
 * Suppress with `// gatetest-ok: <rule-name> <reason>` on the line or the
 * line before.
 */

const { maskSource } = require('../core/source-strip');
const { streamTruth } = require('./resource-leak-proxy-guard');
const { functionSpans, ownTexts, structure } = require('./resource-leak-proxy-spans');
const {
  ID, RESP, index, newlineIndex, lineOf, onErrorPath, enclosers, clearsIn,
} = require('./resource-leak-proxy-index');

const FETCHISH = new RegExp(`(?:^|[^\\w$])(${ID}(?:\\s*\\.\\s*${ID})*)\\s*\\(`, 'y');

function calleeIsFetch(name) {
  const tail = name.split('.').pop();
  return tail.split(/(?=[A-Z])|[_$]/).some((t) => /^(?:fetch|upstream)$/i.test(t));
}

const esc = (v) => v.replace(/\$/g, '\\$');

function responseVars(t) {
  const out = [];
  // The type annotation is bounded: an unbounded `[^=;]+` rescanned a long object literal from every key (19 s at 700 KB).
  // `(?<![\\w$])`, not `\\b`: `\\b` also holds after a `$`, so `a$a$...` restarted the identifier at every `$` (review of 1416a774).
  const re = new RegExp(`(?<![\\w$])(?:(?:const|let|var)\\s+)?(${ID})\\s*(?::[^=;{}()]{1,200})?=\\s*await\\s+`, 'g');
  let m;
  while ((m = re.exec(t))) {
    FETCHISH.lastIndex = m.index + m[0].length - 1;
    const c = FETCHISH.exec(t);
    if (c && calleeIsFetch(c[1])) out.push({ name: m[1], at: m.index, callOpen: FETCHISH.lastIndex - 1 });
  }
  return out;
}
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
    budget: F.budget,
    memo: new Map(),
    decl(name) {
      const list = F.decls.get(name);
      if (!list) return null;
      F.budget.n -= list.length;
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
  const semi = S.semi[s];
  return [s, semi < 0 ? own.length : semi];
}

const EXIT_RE = /(?<![\w$])(?:return|throw)(?![\w$])/;
const IF_RE = /(?<![\w$])if\s*\(/g;

/** Every `if (` of the function, once: { open, close, cons, alt }, and whether each branch exits (computed on first use). */
function ifIndex(F) {
  if (F.ifs) return F.ifs;
  const { own, S } = F;
  F.budget.n -= own.length;
  F.ifs = [];
  IF_RE.lastIndex = 0;
  for (let m = IF_RE.exec(own); m; m = IF_RE.exec(own)) {
    const open = m.index + m[0].length - 1;
    F.ifs.push({ at: m.index, open, close: S.pair[open] });
  }
  return F.ifs;
}

function ifShape(F, g) {
  if (g.cons) return g;
  const { own } = F;
  g.cons = statementRange(F, g.close + 1);
  const el = /^\s*else(?![\w$])/.exec(own.slice(g.cons[1] + 1, g.cons[1] + 40));
  g.alt = el ? statementRange(F, g.cons[1] + 1 + el[0].length) : null;
  return g;
}

function exits(F, g, which) {
  const key = which === 'cons' ? 'consExits' : 'altExits';
  if (g[key] === undefined) {
    const [a, b] = g[which];
    F.budget.n -= b + 1 - a;
    g[key] = EXIT_RE.test(F.own.slice(a, b + 1));
  }
  return g[key];
}

/** Is the read at `at` out of reach of a successful event-stream answer? One indexed pass over the ifs between fetch and read. */
function guarded(F, fetchAt, at, v) {
  const env = envFor(F, v, at);
  const stmtStart = F.S.stmt[at];
  F.budget.n -= at - stmtStart;
  if (inlineGuard(F, stmtStart, at, env)) return true;
  const ifs = ifIndex(F);
  let lo = 0;
  let hi = ifs.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (ifs[mid].at < fetchAt) lo = mid + 1; else hi = mid; }
  for (let k = lo; k < ifs.length && ifs[k].at < at; k += 1) {
    F.budget.n -= 4;
    if (F.budget.n < 0) return true;
    const g = ifs[k];
    if (g.close < 0) continue;
    const { cons, alt } = ifShape(F, g);
    const inCons = at > cons[0] && at < cons[1];
    const inAlt = !!alt && at > alt[0] && at < alt[1];
    const after = at > (alt ? alt[1] : cons[1]);
    if (!inCons && !inAlt && !after) continue;
    const t = streamTruth(F.raw.slice(g.open + 1, g.close), env);
    if (inCons && t === false) return true;
    if (inAlt && t === true) return true;
    if (after && t === true && exits(F, g, 'cons')) return true;
    if (after && t === false && alt && exits(F, g, 'alt')) return true;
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

// A whole identifier not after a `.`: one pattern and a name set, not one compiled regex per buffered value.
const NAME_RE = new RegExp(`(?<![\\w$.])${ID}(?![\\w$])`, 'g');
const NEW_RESP_RE = new RegExp(`\\bnew\\s+${RESP}\\s*\\(`, 'g');
const JSON_REENCODE = /\.json\s*\(|JSON\s*\.\s*stringify\s*\(/;

/** The per-response patterns of forwardIn, compiled once per function and response name (not once per segment). */
function forwardRes(F, v) {
  F.fwd ||= new Map();
  if (!F.fwd.has(v)) {
    const ve = esc(v);
    F.fwd.set(v, {
      field: new RegExp(`\\b${ve}\\.(?:status|statusText|headers)\\b(?!\\s*\\.\\s*(?:get|has)\\b)`),
      copy: new RegExp(`(?:new\\s+Headers\\s*\\(\\s*|of\\s+|\\.\\.\\.|Object\\.fromEntries\\s*\\(\\s*)${ve}\\.headers\\b|${ve}\\.headers\\.(?:forEach|entries)`),
      ret: new RegExp(`\\breturn\\s+(?:await\\s+)?${ve}\\s*[;)}\\n]`),
      ex: new RegExp(`\\.(?:status|writeHead|setHeader|header|set)\\s*\\(\\s*${ve}\\.(?:status|statusCode|headers)\\b[^;]{0,500}`, 'g'),
    });
  }
  return F.fwd.get(v);
}

/** Does own[from, to) answer with upstream `v`'s status or headers? `kind` is the read; `bufs` its values. */
function forwardIn(F, from, to, v, kind, bufs) {
  const seg = F.own.slice(from, to);
  F.budget.n -= seg.length + 16;
  const R = forwardRes(F, v);
  const { field } = R;
  const copy = R.copy.test(seg);
  const hasBuf = (a) => {
    if (/\bawait\s/.test(a)) return true;
    F.budget.n -= a.length;
    NAME_RE.lastIndex = 0;
    for (let n = NAME_RE.exec(a); n; n = NAME_RE.exec(a)) if (bufs.has(n[0])) return true;
    return false;
  };
  const re = NEW_RESP_RE;
  re.lastIndex = 0;
  for (let m = re.exec(seg); m; m = re.exec(seg)) {
    const args = callArgs(F, from + m.index + m[0].length - 1);
    if (!args) continue;
    if (kind === 'json' && JSON_REENCODE.test(args[0] + args[1])) continue;
    // Only the init (the second argument) answers with a status or headers; the body may report them as data.
    if (field.test(args[1]) || (copy && /\bheaders\b/.test(args[1])) || args[1].trim() === v) return true;
  }
  if (R.ret.test(seg)) return true;
  const { ex } = R;
  ex.lastIndex = 0;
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
  let from = S.stmt[at];
  for (;;) {
    const to = close < 0 ? own.length : close;
    if (forwardIn(F, from, to, v, kind, bufs)) return true;
    if (EXIT_RE.test(own.slice(from, to)) || open < 0 || close < 0 || F.budget.n < 0) return false;
    from = close;
    open = S.brace[open];
    close = open >= 0 ? S.pair[open] : own.length;
  }
}

/** Reads of `v` or of a clone of `v`, in source order. */
function readsOf(F, v) {
  const ix = index(F);
  const names = [v, ...(ix.clones().get(v) || [])];
  const all = [];
  // A loop, not push(...list): spreading 128000 reads into one call overflowed the stack.
  for (const n of new Set(names)) for (const r of ix.reads().get(n) || []) all.push(r);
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

function timerUncleared(F, full, ctl) {
  const timer = index(F).timers().get(ctl);
  if (!timer) return false;
  if (!timer.name) return true;
  if (timer.checked !== undefined) return timer.checked;
  timer.checked = true;
  if (!F.fullEncl) { F.budget.n -= full.length; F.fullEncl = enclosers(full); F.fullMemo = new Int8Array(full.length + 1); }
  for (const at of clearsIn(F, full).get(timer.name) || []) {
    if (F.budget.n < 0) break;
    if (!onErrorPath(full, at, F.fullEncl, F.budget, F.fullMemo)) { timer.checked = false; break; }
  }
  return timer.checked;
}

/**
 * A reader loop streams onward only when the loop body itself writes, enqueues or sends each chunk. A loop
 * whose body lies inside a body already read is skipped: that body held no write (or no read), so neither
 * does any part of it. Nested loops then cost their outermost body once (review of 1416a774).
 */
function readerLoopForwards(F) {
  const { own, S } = F;
  const re = /(?<![\w$])(?:while|for)\s*\(/g;
  let outer = [-1, -1];
  for (let m = re.exec(own); m; m = re.exec(own)) {
    if (F.budget.n < 0) return false;
    F.budget.n -= 4;
    const close = S.pair[m.index + m[0].length - 1];
    if (close < 0) continue;
    const [s, e] = statementRange(F, close + 1);
    if (s >= outer[0] && e <= outer[1]) continue;
    const body = own.slice(s, e + 1);
    F.budget.n -= body.length;
    if (/\.read\s*\(/.test(body) && /\b(?:write|enqueue|send)\s*\(/.test(body)) return true;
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
  const fns = ownTexts(masked, spans, budget);
  if (!fns) return { findings: [], notChecked: true };
  for (const { span, base, text: own } of fns) {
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
