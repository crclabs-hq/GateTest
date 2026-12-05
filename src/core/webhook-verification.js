'use strict';
/**
 * Evidence that a webhook handler VERIFIES its caller before it uses the payload (webhook-payload module).
 *
 * Reading a signature header, naming it in a comment, or calling a verifier and ignoring the result proves
 * nothing. Credit is given only for a verification whose FAILURE LEAVES the handler, and only for the code that
 * follows it, inside the block that holds the check. Everything runs on the MASKED handler (strings and comments
 * blanked, offsets kept); header NAMES, which live in strings, are read from the raw twin at the same offsets.
 * Structure (brackets, statements, if/else, function bodies, the step budget) lives in webhook-flow.js.
 *
 * A condition is a boolean expression over terms. A term is a verifier call that is given something from the
 * request, a name assigned from one, or a comparison (not against null/undefined/a literal, not of lengths)
 * involving a signature-derived value. For a condition E:
 *   exitsOnFail(E): when verification FAILS, E is true  (`!V`; any disjunct of an `||`; every conjunct of an `&&`)
 *   falseOnFail(E): when verification FAILS, E is false (`V`; every disjunct of an `||`; any conjunct of an `&&`)
 * and `!` swaps them (De Morgan comes out of the same two rules). So `lenMismatch || !timingSafeEqual(a, b)` and
 * `!(a.length === b.length && timingSafeEqual(a, b))` are exiting checks, `process.env.VERIFY && !verify(r)` and
 * `!(dev || verify(r))` are not.
 *   - exitsOnFail: the code AFTER the if is verified (when the then-branch exits), and its else branch;
 *   - falseOnFail: only the then-branch is verified (the code after it too, if the else exits).
 * An EXIT is `return`, `throw`, `process.exit(` or `ctx.throw(` at the failing branch's own level: a response call
 * without `return` does not stop an Express handler, and a `return` inside a nested callback returns from that.
 * Every body use (a field of the request body, or a later use of a name that holds the body) must lie in a verified
 * region; the declaration that reads the body is not a use. Work is counted in steps; past the limit the answer is
 * null (not checked), never a verdict.
 */

const { BudgetExceeded, charge, makeFlow, skipWs, exitsStrict, chainExits, headerReads, signatureHeaderRead, sortedSigReads, hasRead, fileInfo, helperBody, collectTries, verifiedEnd, mergeRanges, within, SIG_NAME_RE } = require('./webhook-flow');

const THROWING = String.raw`(?:constructEvent(?:Async)?|verifyHeader|jwtVerify|webhooks?\s*\.\s*verify|wh\s*\.\s*verify|svix\w{0,20}\s*\.\s*verify|(?:assert|ensure|require)[\w$]{0,30}(?:sig|signature|hmac|webhook)[\w$]{0,20}|verify[\w$]{0,20}OrThrow)`;
const NAMED = String.raw`(?:verify\w{0,30}Signature|validate\w{0,30}Signature|isValid\w{0,30}Signature|isXHubValid|checkSignature|timingSafeEqual|verifySlack\w{0,30}|verifyGithub\w{0,30}|verifyShopify\w{0,30}|validateRequest|verifyRequest|isFrom[A-Z]\w{0,30})`;
const CUSTOM = String.raw`(?:(?:verify|validate|check|isValid|assert)[\w$]{0,40}(?:sig|signature|hmac|webhook)|(?:sig|signature|hmac|webhook)[\w$]{0,30}(?:valid|verif|check))[\w$]{0,30}`;
const CALL_RE = new RegExp(String.raw`\b(?:${THROWING}|${NAMED}|${CUSTOM})\s*\(`, 'gi');
const THROWING_RE = new RegExp(String.raw`\b${THROWING}\s*\(`, 'gi');
const GENERIC_CALL_RE = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g;
const VERIFY_NAME_RE = /verif|valid|check|auth|compar|match|equal|confirm|genuine|trust|sign/i; // a plain `verify(rawBody, sig)` is a verifier by its ARGUMENT
const STRONG_NAME_RE = /verif|authentic|sign|hmac|webhook/i; // `verify(req)` passes the whole request, headers included
const REQUEST_NAMES = new Set(['req', 'request', 'ctx', 'c', 'event', 'headers']);
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'await', 'new', 'async']);
const ASSIGN_RE = /(?:\b(?:const|let|var)\s+)?(?:(?<![\w$])([A-Za-z_$][\w$]*)|\{([^}]{0,300})\})\s*(?::[^=;\n]{0,60})?(?<![!<>=])=(?![=>])\s*/g;
const FN_RHS_RE = /^\s*(?:async\s+)?(?:function\b|\([^)]{0,200}\)\s*(?::[^=]{0,40})?=>|[\w$]+\s*=>)/;
const BODY_USE_RE = /\b(?:req|request)\s*\.\s*body\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[)|\bawait\s+(?:req|request|c\s*\.\s*req)\s*\.\s*json\s*\(/g;
const BODY_SRC = String.raw`(?:await\s+)?\(?\s*(?:(?:req|request)\s*\.\s*body|ctx\s*\.\s*request\s*\.\s*body|(?:req|request|c\s*\.\s*req)\s*\.\s*(?:json|text)\s*\(\s*\)|JSON\s*\.\s*parse\s*\(\s*(?:(?:req|request)\s*\.\s*)?\w*(?:rawBody|[Rr]aw|[Bb]ody)\w*\s*\))\)?(?!\s*[.\[])`;
const BODY_DECL_RE = new RegExp(String.raw`\b(?:const|let|var)\s+(?:([A-Za-z_$][\w$]*)|\{([^}]*)\})\s*(?::[^=;\n]{0,60})?=\s*${BODY_SRC}`, 'g');
const AUTH_CALL_RE = /\b(?:is(?:Local\w*|Auth\w*)|authenticate\w*|authorize\w*|verify(?:Token|Auth|Jwt|Bearer)\w*|checkAuth\w*|require(?:Auth|Login|Admin)\w*)\s*\(/;
const AUTH_MIDDLEWARE_RE = /\b(?:require|ensure|verify|verifier|authenticate|authorize|auth|protect|guard|login|session|jwt|bearer|apikey|token)\w*|\b(?:check|validate|assert)\w*(?:auth|admin|token|key|session|jwt)\w*|lineMiddleware|twilio\s*\.\s*webhook|signature|hmac|webhook/i;
const SIG_IDENT_RE = /^\w*(?:sig|signature|digest|hmac|mac|expected|provided|token|secret|apikey|key)\w*$/i;
const SIG_TOKEN_RE = /\b\w*(?:sig|signature|digest|hmac)\w*\b/i;
const NOT_REQUEST_RE = /(?<![\w$.])(?![A-Z][A-Z0-9_]*\b)(?!(?:true|false|null|undefined|process|void|new|Buffer|String|JSON|Number|Object|Array|Date|Math|crypto)\b)[A-Za-z_$][\w$]*/;
const AFTER_FALSE_RE = /^\s*(?:===?\s*false|!==?\s*true)\b/;
const LENGTH_RE = /\.\s*(?:length|byteLength|size)\b/;

// ─── terms ────────────────────────────────────────────────────────────────

/** The first comparison in `s` that is not against null/undefined/a literal and not of lengths: { index, op } or null. */
function firstCompare(s) {
  for (const m of s.matchAll(/(===|!==|==|!=)(?!=)/g)) {
    const rest = s.slice(m.index + m[0].length, m.index + m[0].length + 40);
    const left = s.slice(Math.max(0, m.index - 40), m.index);
    if (/^\s*(?:null|undefined|void\s+0)\b/.test(rest) || /^\s*(?:[)&|;,]|$)/.test(rest) || /^\s*(['"`])[^'"`$]*\1/.test(rest) || /(['"`])[^'"`$]*\1\s*$/.test(left)) continue; // null, undefined or a literal on either side
    if (LENGTH_RE.test(left.slice(-12)) || /^\s*[\w$.]*\.\s*(?:length|byteLength|size)\b/.test(rest)) continue; // a length mismatch is not the signature check
    return { index: m.index, op: m[0] };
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
    charge(c, span.to - span.from);
    const b = f.masked.slice(span.from, span.to);
    const compares = /\btimingSafeEqual\s*\(/.test(b) || Boolean(firstCompare(b));
    ok = (compares && (hasRead(f.reads, span.from, span.to) || SIG_TOKEN_RE.test(b))) || new RegExp(CALL_RE.source, 'i').test(b);
  }
  f.helpers.set(name, ok);
  return ok;
}

function sigDerived(c, s, from, to) {
  if (hasRead(c.sigReads, from, to)) return true;
  const toks = s.match(/(?<![\w$.])[A-Za-z_$][\w$]*/g) || [];
  return toks.some((x) => c.sigVars.has(x)) || (c.hasHmac && toks.some((x) => SIG_IDENT_RE.test(x)));
}

/** Does t[from, to) hold a verification term? null, or { neg } (true: the term is the FAILURE test, e.g. `a !== b`). */
function leaf(c, from, to) {
  charge(c, to - from + 1);
  const { t } = c;
  const s = t.slice(from, to);
  const hits = [];
  const call = (idx, evidence) => {
    const open = from + s.indexOf('(', idx);
    const close = c.match[open];
    if (close < 0) return;
    const args = t.slice(open + 1, close);
    const idents = args.match(/(?<![\w$.])[A-Za-z_$][\w$]*/g) || [];
    const proof = hasRead(c.sigReads, open, close) || idents.some((x) => c.sigVars.has(x)) || (STRONG_NAME_RE.test(s.slice(idx, open - from)) && idents.some((x) => REQUEST_NAMES.has(x)));
    if (evidence ? !proof : !NOT_REQUEST_RE.test(args)) return; // constants verify nothing about this request
    hits.push({ at: idx, neg: AFTER_FALSE_RE.test(t.slice(close + 1, close + 16)) });
  };
  for (const m of s.matchAll(CALL_RE)) call(m.index, false);
  for (const m of s.matchAll(GENERIC_CALL_RE)) {
    if (KEYWORDS.has(m[1])) continue;
    if (isHelper(c, m[1])) call(m.index, false);
    else if (VERIFY_NAME_RE.test(m[1])) call(m.index, true);
  }
  for (const m of s.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*/g)) {
    const v = c.verVars.get(m[0]);
    if (v === undefined) continue;
    hits.push({ at: m.index, neg: v !== AFTER_FALSE_RE.test(s.slice(m.index + m[0].length, m.index + m[0].length + 16)) });
  }
  const cmp = firstCompare(s);
  if (cmp && sigDerived(c, s, from, to)) hits.push({ at: cmp.index, neg: cmp.op[0] === '!' });
  return hits.length ? hits.sort((a, b) => a.at - b.at)[0] : null;
}

/** Split t[from, to) at top-level `op` (`||` / `&&`); null when it does not occur. */
function splitTop(c, from, to, op) {
  const { t, match } = c;
  const parts = [];
  let start = from;
  for (let i = from; i < to; i += 1) {
    const ch = t[i];
    if ((ch === '(' || ch === '[' || ch === '{') && match[i] > i && match[i] < to) i = match[i];
    else if (ch === op[0] && t[i + 1] === op[1]) { parts.push([start, i]); start = i + 2; i += 1; }
  }
  charge(c, to - from + 1);
  if (!parts.length) return null;
  parts.push([start, to]);
  return parts;
}

/** { exitsOnFail, falseOnFail } for the condition t[from, to) (see the header). */
function evalExpr(c, fromIn, toIn, depth = 0) {
  const { t, match } = c;
  let from = skipWs(t, fromIn);
  let to = toIn;
  while (to > from && /\s/.test(t[to - 1])) to -= 1;
  while (t[from] === '(' && match[from] === to - 1) {
    to -= 1;
    from = skipWs(t, from + 1);
    while (to > from && /\s/.test(t[to - 1])) to -= 1;
  }
  const none = { exitsOnFail: false, falseOnFail: false };
  if (to <= from || depth > 40) return none;
  const ors = splitTop(c, from, to, '||');
  if (ors) { const r = ors.map(([a, b]) => evalExpr(c, a, b, depth + 1)); return { exitsOnFail: r.some((x) => x.exitsOnFail), falseOnFail: r.every((x) => x.falseOnFail) }; }
  const ands = splitTop(c, from, to, '&&');
  if (ands) { const r = ands.map(([a, b]) => evalExpr(c, a, b, depth + 1)); return { exitsOnFail: r.every((x) => x.exitsOnFail), falseOnFail: r.some((x) => x.falseOnFail) }; }
  if (t[from] === '!' && t[from + 1] !== '=') { const r = evalExpr(c, from + 1, to, depth + 1); return { exitsOnFail: r.falseOnFail, falseOnFail: r.exitsOnFail }; }
  const l = leaf(c, from, to);
  if (!l) return none;
  return l.neg ? { exitsOnFail: true, falseOnFail: false } : { exitsOnFail: false, falseOnFail: true };
}

// ─── names that hold a verification result, a signature, or the body ───────

function trackVars(c) {
  const { t } = c;
  for (const m of t.matchAll(ASSIGN_RE)) {
    const from = m.index + m[0].length;
    const to = Math.max(c.endAt[Math.min(from, t.length - 1)], from);
    if (to - from > 1000 || FN_RHS_RE.test(t.slice(from, from + 260))) continue; // a signature or verification value is a short expression
    const names = m[1] ? [m[1]] : m[2].split(',').map((p) => p.trim().split(':').pop().split('=')[0].trim()).filter((x) => /^[A-Za-z_$][\w$]*$/.test(x));
    if (hasRead(c.sigReads, from, to) || /\bcreateHmac\s*\(/.test(t.slice(from, to))) { for (const x of names) c.sigVars.add(x); c.skips.push([from, to]); }
    const ev = m[1] ? evalExpr(c, from, to) : null;
    if (ev && (ev.exitsOnFail || ev.falseOnFail)) { c.verVars.set(m[1], ev.exitsOnFail); c.skips.push([from, to]); }
  }
}

/** Body-field uses, and later uses of names holding the body; the declaration that reads the body is not a use. */
function bodyUses(c) {
  const { t } = c;
  const decls = [];
  for (const m of t.matchAll(BODY_DECL_RE)) {
    const names = m[1] ? [m[1]] : m[2].split(',').map((p) => p.trim().split(':').pop().split('=')[0].replace(/^\.\.\./, '').trim()).filter((x) => /^[A-Za-z_$][\w$]*$/.test(x));
    decls.push({ names, from: m.index, to: m.index + m[0].length });
  }
  const uses = [];
  let j = 0;
  for (const m of t.matchAll(BODY_USE_RE)) {
    while (j < decls.length && decls[j].to <= m.index) j += 1;
    if (j < decls.length && m.index >= decls[j].from) continue; // a declaration that reads the body is not a use
    uses.push(m.index);
  }
  charge(c, uses.length + decls.length);
  if (decls.length) {
    const from = new Map();
    for (const d of decls) for (const x of d.names) if (!from.has(x)) from.set(x, d.to);
    // Pure serialization of a body alias (Clerk/Svix `const body = JSON.stringify(payload)`)
    // and console.* diagnostic logging before verification are not business-logic uses.
    const serSpans = [];
    for (const m of t.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]{0,60})?=\s*JSON\s*\.\s*stringify\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/g)) {
      if (from.has(m[2]) && m.index >= from.get(m[2])) {
        serSpans.push([m.index, m.index + m[0].length]);
        if (!from.has(m[1])) from.set(m[1], m.index + m[0].length);
      }
    }
    for (const m of t.matchAll(/\bconsole\s*\.\s*(?:log|info|debug|warn|error)\s*\(/g)) {
      const open = m.index + m[0].length - 1;
      if (c.match[open] > open) serSpans.push([open, c.match[open] + 1]);
    }
    charge(c, t.length);
    for (const m of t.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*/g)) {
      if (from.has(m[0]) && m.index >= from.get(m[0]) && !serSpans.some(([a, b]) => m.index >= a && m.index < b)) uses.push(m.index);
    }
  }
  return uses;
}

// ─── regions ──────────────────────────────────────────────────────────────

/** Known throwing verifiers outside an `if` condition: the code after the statement is verified. */
function throwingGates(c) {
  const { t } = c;
  const inCond = new Uint8Array(t.length);
  for (const f of c.ifs) { charge(c, 1); inCond.fill(1, f.open, f.close + 1); }
  const tries = c.tries;
  const stack = [];
  let ti = 0;
  for (const m of t.matchAll(THROWING_RE)) {
    charge(c, 4);
    while (ti < tries.length && tries[ti].start <= m.index) stack.push(tries[ti++]);
    while (stack.length && stack[stack.length - 1].end < m.index) stack.pop();
    const open = m.index + m[0].length - 1;
    if (inCond[m.index] || c.match[open] < 0 || !NOT_REQUEST_RE.test(t.slice(open + 1, c.match[open]))) continue;
    const inner = stack[stack.length - 1];
    if (inner && !(inner.catchR && exitsStrict(c, inner.catchR))) continue; // an empty or logging catch falls through
    const to = Math.max(c.endAt[m.index], m.index);
    c.regions.push([to, verifiedEnd(c, inner ? inner.start : m.index)]);
    c.skips.push([m.index, to]);
  }
}

/** `if (condition)` statements: which code their outcome verifies. */
function ifGates(c) {
  for (const f of c.ifs) {
    const ev = evalExpr(c, f.open + 1, f.close);
    if (ev.exitsOnFail === ev.falseOnFail) continue;
    c.skips.push([f.open, f.close + 1]);
    const after = [f.end, verifiedEnd(c, f.at)];
    if (ev.exitsOnFail) {
      if (f.els) c.regions.push([f.els.start, f.els.end]);
      if (exitsStrict(c, f.th) && chainExits(c, f)) { c.regions.push(after); c.skips.push([f.th.start, f.th.end]); }
    } else {
      c.regions.push([f.th.start, f.th.end]);
      if (f.els && exitsStrict(c, f.els) && chainExits(c, f)) c.regions.push(after);
    }
  }
}

function makeCtx(t, raw, file, opts) {
  const c = makeFlow(t, opts.limit);
  Object.assign(c, { raw, file: file || { masked: t, raw }, sigVars: new Set(), verVars: new Map(), regions: [], skips: [], hasHmac: /\bcreateHmac\s*\(/.test(t) });
  const reads = headerReads(t, raw);
  for (const m of t.matchAll(BODY_USE_RE)) if (m[1] && SIG_NAME_RE.test(m[1])) reads.push({ name: m[1], index: m.index });
  c.sigReads = sortedSigReads(reads);
  return c;
}

/** The verified-before-use verdict: true when a failure-exiting verification covers every body use, false when not, null when not checked. */
function verifiesBeforeUse(masked, raw = masked, file = null, opts = {}) {
  try {
    const c = makeCtx(masked, raw, file, opts);
    if (opts.report) opts.report.limit = c.limit;
    c.tries = collectTries(c);
    c.tryByOpen = new Map(c.tries.map((x) => [x.open, x]));
    trackVars(c);
    throwingGates(c);
    ifGates(c);
    const uses = bodyUses(c);
    if (opts.report) opts.report.steps = c.steps;
    if (c.regions.length === 0) return false;
    const covered = mergeRanges(c.regions);
    const ignored = mergeRanges(c.skips);
    return uses.every((u) => within(covered, u) || within(ignored, u));
  } catch (e) {
    if (e instanceof BudgetExceeded) return null;
    throw e;
  }
}

/** An auth gate whose failure exits before the body fields are used: an `if` on an auth call or a compared token. null: not checked. */
function authGateBeforeUse(masked, middleware = '', opts = {}) {
  if (middleware && AUTH_MIDDLEWARE_RE.test(middleware)) return true;
  try {
    const c = makeFlow(masked, opts.limit);
    const first = (masked.search(BODY_USE_RE) + 1 || Infinity) - 1;
    for (const f of c.ifs) {
      charge(c, 2);
      const cond = masked.slice(f.open, f.close + 1);
      const compared = /[!=]==?/.test(cond);
      const tokenLike = compared && /(?:token|secret|apikey|provided|expected)/i.test(cond);
      if (!(tokenLike || (f.at < first && AUTH_CALL_RE.test(cond))) && !(f.at < first && compared && /(?:key|auth)/i.test(cond) && cond.split(/\W+/).some((x) => SIG_IDENT_RE.test(x)))) continue;
      if (exitsStrict(c, f.th)) return true;
    }
    return false;
  } catch (e) {
    if (e instanceof BudgetExceeded) return null;
    throw e;
  }
}

module.exports = { signatureHeaderRead, verifiesBeforeUse, authGateBeforeUse, headerReads, AUTH_MIDDLEWARE_RE };
