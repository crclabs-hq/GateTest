'use strict';
/**
 * Zero-Trust session invariants (CLAUDE.md "Zero-Trust Security Invariants"):
 *
 *  1. A route that reads an AMBIENT credential (a cookie the browser attaches
 *     by itself) and exports POST / PUT / PATCH / DELETE must run the one
 *     same-origin check (csrfOk and the gates built on it). A route that reads
 *     no cookie authenticates by something a cross-site page cannot send (a
 *     signature, a bearer, an API key, a device token, a body password), or by
 *     nothing at all: it is exempt BY that evidence, found in the source, never
 *     by a path list.
 *  2. Every session / auth cookie GateTest writes carries HttpOnly, SameSite=Lax
 *     (or Strict) and Secure (the production-conditional form is accepted: the
 *     dev server runs over http; a clearing cookie, Max-Age=0, may omit Secure).
 *  3. No session or auth token is written to localStorage / sessionStorage.
 *
 * Every rule has a control pair: a planted source that must fail and the real
 * idiom beside it that must pass, so a silent detector cannot go green.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const APP = path.join(__dirname, '..', 'website', 'app');
const rel = (p) => path.relative(path.join(__dirname, '..'), p).split(path.sep).join('/');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Source without comments, so a word in prose never satisfies or trips a rule. */
function code(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'`\\])\/\/[^\n]*/g, '$1');
}

// ---- 1. mutating routes ----------------------------------------------------
const MUTATING_EXPORT = /export\s+(?:async\s+function|function|const)\s+(?:POST|PUT|PATCH|DELETE)\b/;
// A cookie the browser attaches on its own, read directly or through a helper that reads one.
const READS_COOKIE = /CUSTOMER_COOKIE_NAME|SESSION_COOKIE_NAME|\b(?:req|request)\.cookies\b|\bcookies\(\)|isAdminRequestAsync\(|isAdminRouteRequestAsync\(|adminCredentialKindAsync\(|getAdminLoginFromCookiesAsync\(|verifyCustomerSession\(|requireActor\(|requireOperatorSession\(|requireAdminRouteAsync\(|requireAdminAsync\(|isAdminRequestSameOriginAsync\(|(?:resolveFullReportAccess(?:State)?|checkFullReportAccessState)\(|headers\.get\(\s*["']cookie["']\s*\)/i;
// The same-origin check, directly or through a gate that runs it.
const CHECKS_ORIGIN = /\bcsrfOk\(|requireAdminRouteAsync\(|requireAdminAsync\(|isAdminRequestSameOriginAsync\(|(?:resolveFullReportAccess(?:State)?|checkFullReportAccessState)\(|checkSameOrigin\(|\bsameOrigin\(|requireOperatorSession\(|requireActor\(/;

function classifyRoute(src) {
  const c = code(src);
  if (!MUTATING_EXPORT.test(c)) return 'not-mutating';
  if (!READS_COOKIE.test(c)) return 'no-ambient-credential';
  return CHECKS_ORIGIN.test(c) ? 'cookie-checked' : 'cookie-UNCHECKED';
}

const routes = walk(path.join(APP, 'api')).filter((f) => /route\.(ts|js)$/.test(f));
const mutatingRoutes = routes.filter((f) => classifyRoute(fs.readFileSync(f, 'utf8')) !== 'not-mutating');

describe('mutating routes that read a cookie check the Origin', () => {
  it('the inventory is real: the walk finds the mutating routes, cookie-authenticated ones among them', () => {
    assert.ok(mutatingRoutes.length >= 80, `only ${mutatingRoutes.length} mutating routes found`);
    const kinds = mutatingRoutes.map((f) => classifyRoute(fs.readFileSync(f, 'utf8')));
    if (process.env.ZT_COUNTS) console.log(JSON.stringify(kinds.reduce((a, k) => ((a[k] = (a[k] || 0) + 1), a), {})));
    assert.ok(kinds.filter((k) => k === 'cookie-checked').length >= 40, 'too few cookie-checked routes: the detector is blind');
    assert.ok(kinds.includes('no-ambient-credential'), 'no cookie-free routes found: the detector is blind');
  });

  it('no mutating route reads a cookie without the same-origin check', () => {
    const bad = mutatingRoutes.filter((f) => classifyRoute(fs.readFileSync(f, 'utf8')) === 'cookie-UNCHECKED').map(rel);
    assert.deepEqual(bad, [], `cookie-authenticated mutating route(s) with no csrfOk / gate:\n  ${bad.join('\n  ')}`);
  });

  it('the public forms that send mail or store an address check the Origin too', () => {
    for (const r of ['api/billing/portal/route.ts', 'api/notify/route.ts', 'api/auth/logout/route.ts', 'api/dashboard/route.ts', 'api/account/notifications/route.ts']) {
      assert.match(code(fs.readFileSync(path.join(APP, r), 'utf8')), /\bcsrfOk\(req\)/, r);
    }
  });

  it('control: a planted cookie route without the check fails; with it, or cookie-free, it passes', () => {
    const bare = 'import { cookies } from "next/headers";\nexport async function POST(req) { const c = (await cookies()).get("x"); return Response.json({}); }';
    assert.equal(classifyRoute(bare), 'cookie-UNCHECKED');
    assert.equal(classifyRoute(bare.replace('return', 'if (!csrfOk(req)) return new Response(null,{status:403}); return')), 'cookie-checked');
    assert.equal(classifyRoute('export async function POST(req) { verifyStripeSignature(req); }'), 'no-ambient-credential');
    assert.equal(classifyRoute('export async function GET(req) { return req.cookies.get("x"); }'), 'not-mutating');
    // a csrfOk named only in a comment does not count
    assert.equal(classifyRoute('// csrfOk(req)\nexport async function DELETE(req) { return req.cookies.get("x"); }'), 'cookie-UNCHECKED');
  });
});

// ---- 2. cookie flags -------------------------------------------------------
/** Every place a cookie is written: a header-style `Max-Age=` string or a `cookies.set(` call. */
function cookieWrites(src) {
  const lines = src.split('\n');
  const out = [];
  lines.forEach((line, i) => {
    if (/\.cookies\.set\(|\bcookieStore\.set\(|\bcookies\(\)\.set\(/.test(line)) {
      let j = i; let text = line;
      while (j < lines.length - 1 && !/\)\s*;?\s*$/.test(lines[j].trim()) ) { j += 1; text += '\n' + lines[j]; if (/^\s*\}\s*\)\s*;?\s*$/.test(lines[j])) break; }
      out.push({ line: i + 1, kind: 'object', text });
    } else if (/Max-Age=/.test(line) && /HttpOnly|SameSite|Path=/.test(lines.slice(Math.max(0, i - 6), i + 7).join('\n'))) {
      out.push({ line: i + 1, kind: 'header', text: lines.slice(Math.max(0, i - 6), i + 7).join('\n') });
    }
  });
  return out;
}

/** The flags a cookie write is missing ([] when it is sound). */
function missingFlags(w) {
  const t = w.text; const missing = [];
  const clearing = /Max-Age=0|maxAge:\s*0|,\s*["']{2}\s*,/.test(t);
  if (w.kind === 'header') {
    if (!/HttpOnly/.test(t)) missing.push('HttpOnly');
    if (!/SameSite=(Lax|Strict)/.test(t)) missing.push('SameSite=Lax');
    if (!clearing && !/\bSecure\b/.test(t)) missing.push('Secure');
  } else {
    if (!/httpOnly:\s*true/.test(t)) missing.push('httpOnly');
    if (!/sameSite:\s*["'](lax|strict)["']/.test(t)) missing.push('sameSite lax');
    if (!clearing && !/secure(?::\s*(true|process\.env\.NODE_ENV\s*===\s*["']production["'])|\s*,)/.test(t)) missing.push('secure');
  }
  return missing;
}

describe('every cookie GateTest writes is HttpOnly, SameSite=Lax|Strict and Secure', () => {
  const writes = [];
  for (const f of walk(APP)) {
    // the scanners and probes parse OTHER sites' cookies; only our own writers are audited
    if (/\/(website-scanner|scan-modules|pentest)\b|cookie-security|probes?\./.test(rel(f))) continue;
    for (const w of cookieWrites(fs.readFileSync(f, 'utf8'))) writes.push({ ...w, file: rel(f) });
  }

  it('the walk finds the real cookie writers (not blind)', () => {
    assert.ok(writes.length >= 12, `only ${writes.length} cookie writes found`);
    for (const must of ['password-auth-http.ts', 'admin-session.ts', 'control/session.ts', 'scan-claim-server.ts', 'github/admin-callback']) {
      assert.ok(writes.some((w) => w.file.includes(must)), `${must} cookie write not found`);
    }
  });

  it('no cookie write is missing a flag', () => {
    const bad = writes.map((w) => ({ at: `${w.file}:${w.line}`, missing: missingFlags(w) })).filter((w) => w.missing.length);
    assert.deepEqual(bad, [], 'cookie writes missing flags');
  });

  it('control: planted unsafe cookies are caught, the real idioms pass', () => {
    const hdr = (flags) => ({ kind: 'header', text: ['`s=${t}`', '`Max-Age=60`', '"Path=/"', ...flags].join(', ') });
    assert.deepEqual(missingFlags(hdr([])), ['HttpOnly', 'SameSite=Lax', 'Secure']);
    assert.deepEqual(missingFlags(hdr(['"HttpOnly"', '"SameSite=None"', '"Secure"'])), ['SameSite=Lax']);
    assert.deepEqual(missingFlags(hdr(['"HttpOnly"', '"SameSite=Lax"', '"Secure"'])), []);
    assert.deepEqual(missingFlags({ kind: 'header', text: 's=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax' }), []);
    assert.deepEqual(missingFlags({ kind: 'object', text: 'res.cookies.set("s", t, { path: "/" })' }), ['httpOnly', 'sameSite lax', 'secure']);
    assert.deepEqual(missingFlags({ kind: 'object', text: 'res.cookies.set("s", t, { httpOnly: true, secure: true, sameSite: "lax" })' }), []);
    assert.equal(cookieWrites('x.cookies.set("s", t, {\n httpOnly: true,\n});').length, 1);
  });
});

// ---- 3. no tokens in web storage ------------------------------------------
const STORE_CALL = /\b(?:local|session)Storage\.setItem\(([^;\n]*)/g;
const AUTH_WORDS = /session[_-]?(id|token)|(auth|access|refresh|id|bearer)[_-]?token|jwt|bearer|password|api[_-]?key|secret|CUSTOMER_COOKIE|SESSION_COOKIE|gatetest_customer|gt_admin/i;

function storageViolations(src) {
  const out = []; let m;
  const c = code(src);
  while ((m = STORE_CALL.exec(c))) if (AUTH_WORDS.test(m[1])) out.push(m[0].trim());
  return out;
}

describe('no session or auth token lives in localStorage / sessionStorage', () => {
  it('the walk sees the real storage writes (not blind)', () => {
    const n = walk(APP).reduce((a, f) => a + (code(fs.readFileSync(f, 'utf8')).match(STORE_CALL) || []).length, 0);
    // Floor lowered 6 -> 5 when GT-C.40 retired LaunchView.tsx's localStorage story-id write.
    assert.ok(n >= 5, `only ${n} storage writes found`);
  });
  it('none of them stores an auth credential', () => {
    const bad = [];
    for (const f of walk(APP)) for (const v of storageViolations(fs.readFileSync(f, 'utf8'))) bad.push(`${rel(f)}: ${v}`);
    assert.deepEqual(bad, []);
  });
  it('control: a planted token write is caught; a theme write is not', () => {
    assert.equal(storageViolations('localStorage.setItem("session_token", t);').length, 1);
    assert.equal(storageViolations('window.sessionStorage.setItem(AUTH_KEY, jwt);').length, 1);
    assert.equal(storageViolations('localStorage.setItem(THEME_STORAGE_KEY, next);').length, 0);
    assert.equal(storageViolations('sessionStorage.setItem(P + id, shareToken);').length, 0); // a scan share link, not a login credential
  });
});

// ---- 4. the new gates, run for real ---------------------------------------
describe('customer logout is same-origin only (run for real)', () => {
  const { loadTsRoute } = require('./helpers/load-ts-route');
  function load(ok) {
    const res = (body, init = {}) => { const h = new Map(); return { body, status: init.status ?? 200, headers: { set: (k, v) => h.set(k, v), get: (k) => h.get(k) } }; };
    return loadTsRoute('app/api/auth/logout/route.ts', {
      'next/server': { NextResponse: { json: res } },
      '@/app/lib/password-auth-http': { csrfOk: () => ok },
      '../../../lib/customer-session': { buildCustomerSessionClearCookieHeader: () => 'gt_customer=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax' },
    });
  }
  it('cross-origin: 403 cross_origin and the cookie is not cleared', async () => {
    const r = await load(false).POST({});
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'cross_origin');
    assert.equal(r.headers.get('Set-Cookie'), undefined);
  });
  it('control: same-origin clears the cookie with HttpOnly and SameSite=Lax', async () => {
    const r = await load(true).POST({});
    assert.equal(r.status, 200);
    assert.match(r.headers.get('Set-Cookie'), /gt_customer=; Max-Age=0; Path=\/; HttpOnly; SameSite=Lax/);
  });
});
