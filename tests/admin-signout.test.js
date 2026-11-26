'use strict';
/**
 * AUDIT-5: the admin Sign out must end every identity that grants admin in
 * this browser. /admin also admits a CUSTOMER session whose verified e-mail is
 * on the allow-list, so clearing only the admin cookies left the owner signed
 * in. Handler-level, plus the client helper with a fake fetch.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const crypto = require('node:crypto');
const { fakeAdminSessionDb } = require('./helpers/admin-session-db');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const APP = path.join(WEB, 'app');
const LIB = path.join(APP, 'lib');
const read = (p) => fs.readFileSync(p, 'utf8');

function loadTs(file, mocks = {}) {
  const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
  const { outputText } = ts.transpileModule(read(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: file,
  });
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const realRequire = m.require.bind(m);
  m.require = (id) => (Object.prototype.hasOwnProperty.call(mocks, id) ? mocks[id] : realRequire(id));
  m._compile(outputText, file);
  return m.exports;
}

class FakeResponse {
  constructor(body, init = {}) {
    this.body = body;
    this.status = init.status ?? 200;
    this.setCookies = [];
    this.headers = {
      ...(init.headers || {}),
      set: (k, v) => { if (k.toLowerCase() === 'set-cookie') this.setCookies = [v]; },
      append: (k, v) => { if (k.toLowerCase() === 'set-cookie') this.setCookies.push(v); },
    };
  }
  static json(body, init) { return new FakeResponse(body, init); }
}
const fakeNextServer = { NextResponse: FakeResponse };
const cookiesOf = (c) => ({ get: (n) => (Object.prototype.hasOwnProperty.call(c, n) ? { name: n, value: c[n] } : undefined) });
const fakeReq = ({ method = 'DELETE', cookies = {}, headers = {} } = {}) =>
  ({ method, headers: new Headers(headers), cookies: cookiesOf(cookies) });
const SAME = { 'sec-fetch-site': 'same-origin' };

const SESSION_SECRET = crypto.randomBytes(24).toString('hex');
const OWNER = 'owner@example.com';
const ENV_KEYS = ['GATETEST_ADMIN_PASSWORD', 'NEXT_PUBLIC_BASE_URL', 'SESSION_SECRET', 'GATETEST_ADMIN_USERNAMES',
  'GATETEST_ADMIN_EMAILS', 'DATABASE_URL', 'NODE_ENV'];
let saved, db, session, custLib, authRoute, logoutRoute;

before(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    GATETEST_ADMIN_PASSWORD: 'pw-' + crypto.randomBytes(6).toString('hex'),
    NEXT_PUBLIC_BASE_URL: 'https://gatetest.example', SESSION_SECRET, GATETEST_ADMIN_EMAILS: OWNER,
    DATABASE_URL: 'postgres://fake',
  });
  delete process.env.GATETEST_ADMIN_USERNAMES;
});
after(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

beforeEach(() => {
  const policy = require(path.join(LIB, 'password-auth-policy.js'));
  const { siteUrl } = require(path.join(LIB, 'site-url.js'));
  const csrfOk = (req) => {
    const h = req.headers;
    return policy.checkSameOrigin({
      origin: h.get('origin'), secFetchSite: h.get('sec-fetch-site'), host: h.get('host'),
      forwardedHost: h.get('x-forwarded-host'), forwardedProto: h.get('x-forwarded-proto'),
    }, siteUrl()).ok;
  };
  db = fakeAdminSessionDb();
  const store = loadTs(path.join(LIB, 'admin-session-store.ts'), { './db': db.module });
  custLib = loadTs(path.join(LIB, 'customer-session.ts'));
  session = loadTs(path.join(LIB, 'admin-session.ts'), {
    './admin-allowlist': loadTs(path.join(LIB, 'admin-allowlist.ts')),
    './customer-session': custLib,
    './admin-session-store': store,
  });
  const auth = loadTs(path.join(LIB, 'admin-auth.ts'), { 'next/server': fakeNextServer, './admin-session': session });
  authRoute = loadTs(path.join(APP, 'api', 'admin', 'auth', 'route.ts'), {
    'next/server': fakeNextServer,
    '@/app/lib/secrets/step-up': require(path.join(LIB, 'secrets', 'step-up.js')),
    '@/app/lib/admin-auth': auth,
    '@/app/lib/admin-session': session,
    '@lib/client-ip': { clientIp: () => '1.2.3.4', clientKey: () => '1.2.3.4' },
    '@/app/lib/admin-lockout': {},
    '@/app/lib/password-auth-http': { csrfOk },
  });
  logoutRoute = loadTs(path.join(APP, 'api', 'auth', 'logout', 'route.ts'), {
    'next/server': fakeNextServer,
    '@/app/lib/password-auth-http': { csrfOk },
    '../../../lib/customer-session': custLib,
  });
});

const adminTok = async () => (await session.issueAdminSession('admin', 'password')).token;
const custTok = (email, verified) => custLib.signCustomerSession('someone', email, SESSION_SECRET, undefined, verified);
/** Apply Set-Cookie headers to a jar the way a browser does (Max-Age=0 deletes). */
function applyCookies(jar, setCookies) {
  const out = { ...jar };
  for (const c of setCookies) {
    const [pair, ...attrs] = c.split('; ');
    const name = pair.slice(0, pair.indexOf('='));
    if (attrs.includes('Max-Age=0')) delete out[name];
  }
  return out;
}
const attrsOf = (h) => h.split('; ').slice(1).sort();

describe('admin sign-out ends every identity that grants admin', () => {
  it('admin session only: clears the admin cookies, customerSessionCleared false', async () => {
    const jar = { gatetest_admin_session: await adminTok() };
    const out = await authRoute.DELETE(fakeReq({ cookies: jar, headers: SAME }));
    assert.equal(out.status, 200);
    assert.equal(out.body.revoked, true);
    assert.equal(out.body.customerSessionCleared, false);
    assert.ok(out.setCookies.some((c) => c.startsWith('gatetest_admin_session=; Max-Age=0')));
    assert.ok(!out.setCookies.some((c) => c.startsWith('gatetest_customer=')));
  });

  it('allow-listed verified customer session: cleared too, and the admin login is then null', async () => {
    const jar = { gatetest_admin_session: await adminTok(), gatetest_customer: custTok(OWNER, true) };
    assert.equal(await session.getAdminLoginFromCookiesAsync(cookiesOf(jar)), 'admin', 'control: signed in before');
    const out = await authRoute.DELETE(fakeReq({ cookies: jar, headers: SAME }));
    assert.equal(out.body.customerSessionCleared, true);
    const clear = out.setCookies.find((c) => c.startsWith('gatetest_customer='));
    assert.ok(clear, 'customer clear header emitted');
    assert.deepEqual(attrsOf(clear), attrsOf(custLib.buildCustomerSessionClearCookieHeader()));
    assert.equal(await session.getAdminLoginFromCookiesAsync(cookiesOf(applyCookies(jar, out.setCookies))), null);
  });

  it('email admin session + customer cookie: revokes DB session and clears both cookies; bare customer cookie never had admin', async () => {
    const bare = { gatetest_customer: custTok(OWNER, true) };
    assert.equal(await session.getAdminLoginFromCookiesAsync(cookiesOf(bare)), null, 'stateless customer cookie never grants admin');
    const emailAdminTok = (await session.issueAdminSession(OWNER, 'email')).token;
    const jar = { gatetest_admin_session: emailAdminTok, gatetest_customer: custTok(OWNER, true) };
    assert.equal(await session.getAdminLoginFromCookiesAsync(cookiesOf(jar)), OWNER, 'control: revocable email admin session admitted before');
    const out = await authRoute.DELETE(fakeReq({ cookies: jar, headers: SAME }));
    assert.equal(out.body.revoked, true);
    assert.equal(await session.getAdminLoginFromCookiesAsync(cookiesOf(jar)), null, 'revoked in DB even if cookie is replayed');
    assert.equal(await session.getAdminLoginFromCookiesAsync(cookiesOf(applyCookies(jar, out.setCookies))), null);
  });

  it('a non-admin customer session is left alone', async () => {
    for (const [email, verified] of [['other@example.com', true], [OWNER, false]]) {
      const jar = { gatetest_admin_session: await adminTok(), gatetest_customer: custTok(email, verified) };
      const out = await authRoute.DELETE(fakeReq({ cookies: jar, headers: SAME }));
      assert.equal(out.body.customerSessionCleared, false);
      assert.ok(!out.setCookies.some((c) => c.startsWith('gatetest_customer=')), `${email} verified=${verified} untouched`);
    }
  });

  it('cross-origin is refused 403 and clears nothing', async () => {
    const jar = { gatetest_admin_session: await adminTok(), gatetest_customer: custTok(OWNER, true) };
    const out = await authRoute.DELETE(fakeReq({ cookies: jar, headers: { 'sec-fetch-site': 'cross-site' } }));
    assert.equal(out.status, 403);
    assert.deepEqual(out.setCookies, []);
    assert.equal(db.rows.filter((r) => r.revoked_at).length, 0);
  });
});

describe('the customer clear header mirrors how the cookie is set', () => {
  it('same name, Path, HttpOnly, SameSite as the set header; Secure in production only; logout uses the one builder', async () => {
    // The set header, read from the one function that builds it for sign-in.
    const fn = read(path.join(LIB, 'password-auth-http.ts')).match(/function sessionCookieHeader[\s\S]*?\n}\n/)[0];
    const setAttrs = [...fn.matchAll(/^\s+"([^"$]+)",?$/gm)].map((m) => m[1]).sort();
    assert.deepEqual(setAttrs, ['HttpOnly', 'Path=/', 'SameSite=Lax']);
    assert.match(fn, /isProduction \? \["Secure"\]/);
    for (const prod of [false, true]) {
      process.env.NODE_ENV = prod ? 'production' : 'test';
      const clear = custLib.buildCustomerSessionClearCookieHeader();
      const expected = [...setAttrs, ...(prod ? ['Secure'] : [])].sort();
      assert.deepEqual(attrsOf(clear).filter((a) => !/^Max-Age=/.test(a)), expected);
      assert.equal(/; Secure/.test(clear), prod, `Secure iff production (prod=${prod})`);
      assert.match(clear, /^gatetest_customer=; Max-Age=0; /);
      const out = await logoutRoute.POST(fakeReq({ method: 'POST', headers: SAME }));
      assert.deepEqual(out.setCookies, [clear]);
    }
  });
});

describe('the client sign-out helper', () => {
  const helper = () => loadTs(path.join(APP, 'admin', 'sign-out.ts'));
  it('2xx -> ok', async () => {
    const calls = [];
    const r = await helper().requestAdminSignOut(async (u, i) => { calls.push([u, i.method]); return { ok: true, status: 200 }; });
    assert.deepEqual(r, { ok: true, error: null });
    assert.deepEqual(calls, [['/api/admin/auth', 'DELETE']]);
  });
  it('403 -> not ok, says so', async () => {
    const r = await helper().requestAdminSignOut(async () => ({ ok: false, status: 403 }));
    assert.equal(r.ok, false);
    assert.match(r.error, /403|refused/i);
  });
  it('network error -> not ok, says so', async () => {
    const r = await helper().requestAdminSignOut(async () => { throw new Error('offline'); });
    assert.equal(r.ok, false);
    assert.match(r.error, /reach|network|try again/i);
  });
});
