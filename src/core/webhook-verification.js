'use strict';
/**
 * Evidence that a webhook handler VERIFIES its caller before it uses the payload (webhook-payload module).
 *
 * Reading a signature header, naming it in a comment, or calling a verifier and ignoring the result proves
 * nothing. Credit is given only for a verification whose FAILURE LEAVES the handler, and only for the code that
 * follows it. Everything runs on the MASKED handler (strings and comments blanked, offsets kept); header NAMES,
 * which live in strings, are read from the raw twin at the same offsets.
 *
 * A verification term is one of: a verifier call that is given something from the request (a known throwing
 * verifier, a `verify*Signature`-style name, `timingSafeEqual`, a same-file helper whose body compares a
 * signature), a variable assigned from one, or a comparison (not against null/undefined/a literal) involving the
 * signature header, a value read from it, or an HMAC digest.
 *   - negative `if (!term) <exit>`: the code AFTER the if is verified (and an else branch);
 *   - positive `if (term) { ... }`: only the then-branch is verified (the code after it too, if the else exits);
 *   - a known THROWING verifier as a statement or assignment: the code after it, unless it sits in a try whose
 *     catch falls through.
 * An EXIT is `return`, `throw`, `process.exit(` or `ctx.throw(` directly in the failing branch: a response call
 * (`res.status(401)`, `res.sendStatus(401)`) without `return` does not stop an Express handler.
 * Every body-field use must lie inside a verified region; a use before the verification is not covered.
 * Work is counted in steps (never a clock); past the limit nothing is credited.
 */

const EXIT_RE = /\b(?:return|throw)\b|\bprocess\s*\.\s*exit\s*\(|\bctx\s*\.\s*throw\s*\(/;
const THROWING = String.raw`(?:constructEvent(?:Async)?|verifyHeader|webhooks?\s*\.\s*verify|wh\s*\.\s*verify|svix\w{0,20}\s*\.\s*verify)`;
const NAMED = String.raw`(?:verify\w{0,30}Signature|validate\w{0,30}Signature|isValid\w{0,30}Signature|checkSignature|timingSafeEqual|verifySlack\w{0,30}|verifyGithub\w{0,30}|verifyShopify\w{0,30})`;
const CUSTOM = String.raw`(?:(?:verify|validate|check|isValid|assert)[\w$]{0,40}(?:sig|signature|hmac|webhook)|(?:sig|signature|hmac|webhook)[\w$]{0,30}(?:valid|verif|check))[\w$]{0,30}`;
const CALL_SRC = String.raw`\b(?:${THROWING}|${NAMED}|${CUSTOM})\s*\(`;
const CALL_RE = new RegExp(CALL_SRC, 'gi');
const THROWING_RE = new RegExp(String.raw`\b${THROWING}\s*\(`, 'g');
const GENERIC_CALL_RE = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g;
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'await', 'new', 'async']);
const DEF_RE = /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]{0,200}\)\s*(?::[^=]{0,40})?=>|[A-Za-z_$][\w$]*\s*=>)/g;
const ASSIGN_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]{0,60})?=(?!=)\s*/g;
const BODY_USE_RE = /\b(?:req|request)\s*\.\s*body\s*\.\s*[A-Za-z_$]|\bawait\s+(?:req|request|c\s*\.\s*req)\s*\.\s*json\s*\(/g;
const AUTH_CALL_RE = /\b(?:is(?:Local\w*|Auth\w*)|authenticate\w*|authorize\w*|verify(?:Token|Auth|Jwt|Bearer)\w*|checkAuth\w*|require(?:Auth|Login|Admin)\w*)\s*\(/;
const AUTH_MIDDLEWARE_RE = /\b(?:require|ensure|verify|authenticate|authorize|auth|protect|guard|login|session|jwt|bearer|apikey|token)\w*/i;
const SIGNATURE_HEADER_NAME_RE = /signature|hmac/i;
const SIG_NAME_RE = /sig|hmac|digest/i; // a header a comparison may be about (x-sig counts here; it does not make a route a receiver)
const SIG_IDENT_RE = /^\w*(?:sig|signature|digest|hmac|mac|expected|provided|token|secret|apikey|key)\w*$/i;
const SIG_TOKEN_RE = /\b\w*(?:sig|signature|digest|hmac)\w*\b/i;
const NOT_REQUEST_RE = /(?<![\w$.])(?![A-Z][A-Z0-9_]*\b)(?!(?:true|false|null|undefined|process|void|new|Buffer|String|JSON|Number|Object|Array|Date|Math|crypto)\b)[A-Za-z_$][\w$]*/;

const HEADER_READ_RES = [
  /\b(?:req|request|ctx\s*\.\s*request|c\s*\.\s*req)\s*\.\s*headers\s*\[\s*(['"`])( *)\1\s*\]/gd,
  /\.\s*(?:header|get|getHeader)\s*\(\s*(['"`])( *)\1\s*\)/gd,
];

/** Header names a handler reads in code: [{ name, index }]. */
function headerReads(masked, raw) {
  const out = [];
  for (const re of HEADER_READ_RES) {
    for (const m of masked.matchAll(re)) out.push({ name: raw.slice(m.indices[2][0], m.indices[2][1]).toLowerCase(), index: m.index });
  }
  return out;
}

/** A provider signature header (`stripe-signature`, `x-hub-signature-256`, `x-slack-signature`, any `*-hmac-*`) is read in code. */
function signatureHeaderRead(masked, raw) {
  return headerReads(masked, raw).some((h) => SIGNATURE_HEADER_NAME_RE.test(h.name));
}

// ─── structure: bracket partners, statements, if/else ─────────────────────

function makeCtx(t, raw, file) {
  const match = new Int32Array(t.length).fill(-1);
  const stack = [];
  for (let i = 0; i < t.length; i += 1) {
    const ch = t.charCodeAt(i);
    if (ch === 40 || ch === 91 || ch === 123) stack.push(i);
    else if (ch === 41 || ch === 93 || ch === 125) { const o = stack.pop(); if (o !== undefined) { match[o] = i; match[i] = o; } }
  }
  const c = { t, raw, file: file || { masked: t, raw }, match, steps: 0, limit: t.length * 8 + 200000, ifs: [], sigVars: new Set(), verVars: new Set() };
  c.sigReads = sortedSigReads(headerReads(t, raw));
  c.hasHmac = /\bcreateHmac\s*\(/.test(t);
  c.ifs = collectIfs(c);
  return c;
}

function sortedSigReads(reads) {
  return reads.filter((r) => SIG_NAME_RE.test(r.name)).map((r) => r.index).sort((a, b) => a - b);
}

/** Is there a signature-header read at an offset in [from, to)? (binary search) */
function hasRead(sorted, from, to) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid] < from) lo = mid + 1; else hi = mid; }
  return lo < sorted.length && sorted[lo] < to;
}

function skipWs(t, i) {
  let k = i;
  while (k < t.length && /\s/.test(t[k])) k += 1;
  return k;
}

/** End (exclusive) of the simple statement starting at `i`: `;`, or a newline that does not continue the expression. */
function stmtEnd(c, i) {
  const { t, match } = c;
  for (let j = i; j < t.length; j += 1) {
    c.steps += 1;
    const ch = t[j];
    if ((ch === '(' || ch === '[' || ch === '{') && match[j] > j) { j = match[j]; continue; }
    if (ch === ';') return j + 1;
    if (ch === '\n') {
      const prev = /(\S)\s*$/.exec(t.slice(Math.max(i, j - 40), j));
      const next = /\S/.exec(t.slice(j, j + 80));
      if (!(prev && '([{,=+-*/&|?:.<>!%^~'.includes(prev[1])) && !(next && '.?:,+*/&|=<>%^'.includes(next[0]))) return j;
    }
  }
  return t.length;
}

function branch(c, from, depth) {
  const { t, match } = c;
  const i = skipWs(t, from);
  if (t[i] === '{' && match[i] > i) return { start: i + 1, end: match[i], next: match[i] + 1 };
  if (depth < 20 && /^if\s*\(/.test(t.slice(i, i + 12))) {
    const inner = parseIf(c, i, depth + 1);
    if (inner) return { start: i, end: inner.end, next: inner.end };
  }
  const e = stmtEnd(c, i);
  return { start: i, end: e, next: e };
}

/** { open, close, th, els, end } for the `if` at `at`, or null. */
function parseIf(c, at, depth = 0) {
  const { t, match } = c;
  const open = t.indexOf('(', at);
  const close = open < 0 ? -1 : match[open];
  if (close < 0) return null;
  const th = branch(c, close + 1, depth);
  const k = skipWs(t, th.next);
  if (t.startsWith('else', k) && !/[\w$]/.test(t[k + 4] || '')) {
    const els = branch(c, k + 4, depth);
    return { at, open, close, th, els, end: els.next };
  }
  return { at, open, close, th, els: null, end: th.next };
}

function collectIfs(c) {
  const out = [];
  for (const m of c.t.matchAll(/\bif\s*\(/g)) {
    if (/\belse\s*$/.test(c.t.slice(Math.max(0, m.index - 12), m.index))) continue;
    const info = parseIf(c, m.index);
    if (info) out.push(info);
  }
  return out;
}

/** Does the branch exit at its own level? Nested blocks and nested `if` statements (a conditional exit) are not looked into. */
function exitsStrict(c, r) {
  const { t, match } = c;
  let lo = 0;
  let hi = c.ifs.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (c.ifs[mid].at < r.start) lo = mid + 1; else hi = mid; }
  let out = '';
  let pos = r.start;
  const piece = (from, to) => {
    for (let i = from; i < to;) {
      c.steps += 1;
      const o = t.indexOf('{', i);
      if (o < 0 || o >= to) { out += t.slice(i, to); return; }
      out += `${t.slice(i, o)} `;
      i = match[o] > o ? match[o] + 1 : o + 1;
    }
  };
  for (; lo < c.ifs.length && c.ifs[lo].at < r.end; lo += 1) {
    if (c.ifs[lo].at < pos) continue;
    piece(pos, c.ifs[lo].at);
    pos = Math.min(c.ifs[lo].end, r.end);
  }
  piece(pos, r.end);
  return EXIT_RE.test(out);
}

// ─── verification terms ───────────────────────────────────────────────────

function notBefore(s, idx) {
  const w = s.slice(Math.max(0, idx - 80), idx).replace(/(?:[\w$]+\s*\.\s*)+$/, '');
  return w.replace(/\s+$/, '').replace(/\bawait$/, '').replace(/[\s(]+$/, '').endsWith('!');
}

/** The first comparison in `s` that is not against null/undefined/a literal: { index, op } or null. */
function firstCompare(s) {
  for (const m of s.matchAll(/(===|!==|==|!=)(?!=)/g)) {
    const rest = s.slice(m.index + m[0].length, m.index + m[0].length + 40);
    const left = s.slice(Math.max(0, m.index - 40), m.index);
    if (/^\s*(?:null|undefined|void\s+0)\b/.test(rest) || /^\s*(?:[)&|;,]|$)/.test(rest) || /^\s*(['"`])[^'"`$]*\1/.test(rest) || /(['"`])[^'"`$]*\1\s*$/.test(left)) continue; // null, undefined or a literal on either side
    return { index: m.index, op: m[0] };
  }
  return null;
}

function fileInfo(c) {
  const f = c.file;
  if (fileInfo.cache && fileInfo.cache.masked === f.masked) return fileInfo.cache;
  const defs = new Map();
  for (const m of f.masked.matchAll(DEF_RE)) if (!defs.has(m[1] || m[2])) defs.set(m[1] || m[2], m.index);
  fileInfo.cache = { masked: f.masked, defs, helpers: new Map(), reads: sortedSigReads(headerReads(f.masked, f.raw)) };
  return fileInfo.cache;
}

/** The text of the same-file helper definition starting at `at` (its block or its expression body, bounded). */
function helperBody(masked, at) {
  const s = masked.slice(at, at + 4000);
  const arrow = s.search(/=>/);
  const brace = s.indexOf('{');
  if (arrow >= 0 && (brace < 0 || arrow < brace)) return { from: at + arrow, to: at + arrow + Math.min(800, (s.indexOf(';', arrow) + 1) || 800) };
  if (brace < 0) return null;
  let depth = 0;
  for (let k = brace; k < s.length; k += 1) {
    if (s[k] === '{') depth += 1;
    else if (s[k] === '}' && --depth === 0) return { from: at + brace, to: at + k + 1 };
  }
  return null;
}

/** One level of same-file resolution: the helper's body compares a value derived from the signature. */
function isHelper(c, name) {
  const f = fileInfo(c);
  if (f.helpers.has(name)) return f.helpers.get(name);
  const at = f.defs.get(name);
  let ok = false;
  const span = at === undefined ? null : helperBody(f.masked, at);
  if (span) {
    const b = f.masked.slice(span.from, span.to);
    const compares = /\btimingSafeEqual\s*\(/.test(b) || Boolean(firstCompare(b));
    ok = compares && (hasRead(f.reads, span.from, span.to) || SIG_TOKEN_RE.test(b));
    ok = ok || new RegExp(CALL_SRC, 'i').test(b);
  }
  f.helpers.set(name, ok);
  return ok;
}

function sigDerived(c, s, from, to) {
  if (hasRead(c.sigReads, from, to)) return true;
  const toks = s.match(/(?<![\w$.])[A-Za-z_$][\w$]*/g) || [];
  return toks.some((x) => c.sigVars.has(x)) || (c.hasHmac && toks.some((x) => SIG_IDENT_RE.test(x)));
}

/** Verification terms in t[from, to): [{ at, neg }] in source order. */
function verifyTerms(c, from, to) {
  c.steps += to - from;
  const s = c.t.slice(from, to);
  const out = [];
  const addCall = (idx) => {
    const open = from + s.indexOf('(', idx);
    const close = c.match[open];
    if (close < 0 || !NOT_REQUEST_RE.test(c.t.slice(open + 1, close))) return; // constant arguments verify nothing about this request
    out.push({ at: idx, neg: notBefore(s, idx) || /^\s*===?\s*false\b/.test(c.t.slice(close + 1, close + 16)) });
  };
  for (const m of s.matchAll(CALL_RE)) addCall(m.index);
  for (const m of s.matchAll(GENERIC_CALL_RE)) if (!KEYWORDS.has(m[1]) && isHelper(c, m[1])) addCall(m.index);
  for (const m of s.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*/g)) {
    if (c.verVars.has(m[0])) out.push({ at: m.index, neg: notBefore(s, m.index) || /^\s*===?\s*false\b/.test(s.slice(m.index + m[0].length, m.index + m[0].length + 16)) });
  }
  const cmp = firstCompare(s);
  if (cmp && sigDerived(c, s, from, to)) out.push({ at: cmp.index, neg: cmp.op[0] === '!' });
  return out.sort((a, b) => a.at - b.at);
}

/** `const ok = <verification term>` and `const sig = req.headers['x-signature']` / `createHmac(...)` names. */
function trackVars(c) {
  for (const m of c.t.matchAll(ASSIGN_RE)) {
    const from = m.index + m[0].length;
    const to = stmtEnd(c, from);
    if (hasRead(c.sigReads, from, to) || /\bcreateHmac\s*\(/.test(c.t.slice(from, to))) c.sigVars.add(m[1]);
    if (verifyTerms(c, from, to).length) c.verVars.add(m[1]);
  }
}

// ─── regions ──────────────────────────────────────────────────────────────

function collectTries(c) {
  const { t, match } = c;
  const out = [];
  for (const m of t.matchAll(/\btry\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    if (match[open] < 0) continue;
    const k = skipWs(t, match[open] + 1);
    let catchR = null;
    if (t.startsWith('catch', k)) {
      let j = skipWs(t, k + 5);
      if (t[j] === '(' && match[j] > j) j = skipWs(t, match[j] + 1);
      if (t[j] === '{' && match[j] > j) catchR = { start: j + 1, end: match[j] };
    }
    out.push({ start: m.index, end: match[open], catchR });
  }
  return out;
}

/** Known throwing verifiers outside an `if` condition: the code after the statement is verified. */
function throwingGates(c, regions, skips) {
  const { t } = c;
  const inCond = new Uint8Array(t.length);
  for (const f of c.ifs) inCond.fill(1, f.open, f.close + 1);
  const tries = collectTries(c);
  const stack = [];
  let ti = 0;
  for (const m of t.matchAll(THROWING_RE)) {
    while (ti < tries.length && tries[ti].start <= m.index) stack.push(tries[ti++]);
    while (stack.length && stack[stack.length - 1].end < m.index) stack.pop();
    const open = m.index + m[0].length - 1;
    if (inCond[m.index] || c.match[open] < 0 || !NOT_REQUEST_RE.test(t.slice(open + 1, c.match[open]))) continue;
    const inner = stack[stack.length - 1];
    if (inner && !(inner.catchR && exitsStrict(c, inner.catchR))) continue; // an empty or logging catch falls through
    const back = /[\n;{}][^\n;{}]*$/.exec(t.slice(Math.max(0, m.index - 300), m.index));
    const to = stmtEnd(c, m.index);
    regions.push([to, t.length]);
    skips.push([back ? m.index - back[0].length + 1 : m.index, to]);
  }
}

/** `if (term)` statements: which code their outcome verifies. */
function ifGates(c, regions, skips) {
  const n = c.t.length;
  for (const f of c.ifs) {
    const terms = verifyTerms(c, f.open, f.close);
    if (!terms.length) continue;
    const { neg } = terms[0];
    const cond = c.t.slice(f.open, f.close + 1);
    if (neg ? /&&/.test(cond) : /\|\|/.test(cond)) continue; // the other operand lets an unverified request through
    skips.push([f.open, f.close + 1]);
    if (neg) {
      if (f.els) regions.push([f.els.start, f.els.end]);
      if (exitsStrict(c, f.th)) { regions.push([f.end, n]); skips.push([f.th.start, f.th.end]); }
    } else {
      regions.push([f.th.start, f.th.end]);
      if (f.els && exitsStrict(c, f.els)) regions.push([f.end, n]);
    }
  }
}

function mergeRanges(list) {
  const sorted = list.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const r of sorted) {
    if (out.length && r[0] <= out[out.length - 1][1]) out[out.length - 1][1] = Math.max(out[out.length - 1][1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

function within(ranges, x) {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (x < ranges[mid][0]) hi = mid - 1;
    else if (x >= ranges[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/** The verified-before-use verdict: true when a failure-exiting verification covers every body-field use. */
function verifiesBeforeUse(masked, raw = masked, file = null) {
  const c = makeCtx(masked, raw, file);
  const regions = [];
  const skips = [];
  trackVars(c);
  throwingGates(c, regions, skips);
  ifGates(c, regions, skips);
  if (c.steps > c.limit || regions.length === 0) return false;
  const covered = mergeRanges(regions);
  const ignored = mergeRanges(skips);
  for (const m of masked.matchAll(BODY_USE_RE)) if (!within(covered, m.index) && !within(ignored, m.index)) return false;
  return true;
}

/** An auth gate whose failure exits before the body fields are used: an `if` on an auth call or a compared token. */
function authGateBeforeUse(masked, middleware = '') {
  if (middleware && AUTH_MIDDLEWARE_RE.test(middleware)) return true;
  const c = makeCtx(masked, masked, null);
  const first = (masked.search(BODY_USE_RE) + 1 || Infinity) - 1;
  for (const f of c.ifs) {
    if (!exitsStrict(c, f.th)) continue;
    const cond = masked.slice(f.open, f.close + 1);
    const compared = /[!=]==?/.test(cond);
    if (f.at < first && (AUTH_CALL_RE.test(cond) || (compared && /(?:token|secret|apikey|key|auth|provided|expected)/i.test(cond) && cond.split(/\W+/).some((x) => SIG_IDENT_RE.test(x))))) return true;
    // a compared token anywhere before the first field use, exited on later (the destructure may come first)
    if (compared && /(?:token|secret|apikey|provided|expected)/i.test(cond)) return true;
  }
  return false;
}

module.exports = { signatureHeaderRead, verifiesBeforeUse, authGateBeforeUse, headerReads };
