'use strict';
/**
 * GT-3.4 part 2: a revoked admin session stops working.
 *
 * The REAL admin-session-store, admin-session, admin-auth, admin-guard and the
 * auth + revoke-all routes run against an in-memory stand-in for Postgres
 * (tests/helpers/admin-session-db.js). The control pair, per the plan proof:
 *
 *   A works                          | A after logout is refused
 *   B works after A is revoked       | "revoke all" kills B
 *   a forged jti (valid signature, no row) is refused
 *
 * plus the fail-closed cases: an unreadable store never grants admin (and says
 * "not checked"), an old-shape token is refused, the retired gt_admin cookie
 * is refused while the X-Admin-Token header still works.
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
function fakeReq({ method = 'GET', cookies = {}, headers = {}, body } = {}) {
  return { method, headers: new Headers(headers), cookies: cookiesOf(cookies), json: async () => body };
}
const SAME = { 'sec-fetch-site': 'same-origin' };

const PASSWORD = 'revocation-test-' + crypto.randomBytes(6).toString('hex');
const SESSION_SECRET = crypto.randomBytes(24).toString('hex');
const ENV_KEYS = ['GATETEST_ADMIN_PASSWORD', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'NEXT_PUBLIC_BASE_URL',
  'SESSION_SECRET', 'GATETEST_ADMIN_USERNAMES', 'GATETEST_ADMIN_EMAILS', 'DATABASE_URL'];

let db, store, session, auth, guard, authRoute, revokeAllRoute, saved;

before(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    GATETEST_ADMIN_PASSWORD: PASSWORD, GITHUB_CLIENT_ID: 'c', GITHUB_CLIENT_SECRET: 's',
    NEXT_PUBLIC_BASE_URL: 'https://gatetest.example', SESSION_SECRET, GATETEST_ADMIN_USERNAMES: 'owner-login',
    DATABASE_URL: 'postgres://fake',
  });
  delete process.env.GATETEST_ADMIN_EMAILS;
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
  store = loadTs(path.join(LIB, 'admin-session-store.ts'), { './db': db.module });
  session = loadTs(path.join(LIB, 'admin-session.ts'), {
    './admin-allowlist': loadTs(path.join(LIB, 'admin-allowlist.ts')),
    './customer-session': loadTs(path.join(LIB, 'customer-session.ts')),
    './admin-session-store': store,
  });
  auth = loadTs(path.join(LIB, 'admin-auth.ts'), { 'next/server': fakeNextServer, './admin-session': session });
  guard = loadTs(path.join(LIB, 'admin-guard.ts'), {
    'next/server': fakeNextServer, './admin-auth': auth, './admin-session': session, './password-auth-http': { csrfOk },
  });
  authRoute = loadTs(path.join(APP, 'api', 'admin', 'auth', 'route.ts'), {
    'next/server': fakeNextServer,
    '@/app/lib/secrets/step-up': require(path.join(LIB, 'secrets', 'step-up.js')),
    '@/app/lib/admin-auth': auth,
    '@/app/lib/admin-session': session,
    '@lib/client-ip': { clientIp: () => '1.2.3.4', clientKey: () => '1.2.3.4' },
    '@/app/lib/admin-lockout': {
      checkLockout: async () => ({ locked: false, checked: true }), recordFailure: async () => ({ locked: false, checked: true }), recordSuccess: async () => {},
      recordLockedRejection: async () => {}, LOCKOUT_MS: 1,
    },
    '@/app/lib/password-auth-http': { csrfOk },
  });
  revokeAllRoute = loadTs(path.join(APP, 'api', 'admin', 'auth', 'revoke-all', 'route.ts'), {
    'next/server': fakeNextServer,
    '@/app/lib/admin-guard': guard,
    '@/app/lib/secrets/step-up': require(path.join(LIB, 'secrets', 'step-up.js')),
    '@/app/lib/admin-session-store': store,
    '@/app/lib/admin-session': session,
  });
});

const mint = async (login = 'admin', kind = 'password') => (await session.issueAdminSession(login, kind)).token;
const asCookie = (token) => ({ gatetest_admin_session: token });
const gate = (token, extra = {}) => guard.requireAdminRouteAsync(fakeReq({ cookies: asCookie(token), ...extra }));
const refused = (r) => r && r.status === 401;
const stepUpLib = require(path.join(LIB, 'secrets', 'step-up.js'));
/** A genuine step-up cookie for the session behind `token`: what POST /api/admin/step-up mints after a factor. */
const freshFor = async (token) => stepUpLib.mintFreshToken(stepUpLib.freshKey(process.env), await session.adminStepUpBindingAsync(cookiesOf(asCookie(token)))).token;
const stepGate = (token, fresh) => guard.requireAdminRouteAsync(
  fakeReq({ method: 'POST', cookies: { ...asCookie(token), ...(fresh ? { gt_admin_fresh: fresh } : {}) }, headers: SAME }),
  { mutating: true, fresh: true },
);

describe('the control pair: a session works until it is revoked, and only that session stops', () => {
  it('A works', async () => {
    assert.equal(await gate(await mint()), null);
  });

  it('A after logout is refused (401), the response clears the cookie, and the store says revoked', async () => {
    const a = await mint();
    assert.equal(await gate(a), null, 'control: A works before logout');
    const out = await authRoute.DELETE(fakeReq({ method: 'DELETE', cookies: asCookie(a), headers: SAME }));
    assert.equal(out.status, 200);
    assert.equal(out.body.revoked, true);
    assert.ok(out.setCookies.some((c) => /^gatetest_admin_session=; Max-Age=0/.test(c)), 'session cookie cleared');
    assert.ok(refused(await gate(a)), 'the same token, replayed, is refused');
    assert.equal(db.rows.filter((r) => r.revoked_at).length, 1);
  });

  it('B still works after A is revoked', async () => {
    const a = await mint(); const b = await mint();
    await authRoute.DELETE(fakeReq({ method: 'DELETE', cookies: asCookie(a), headers: SAME }));
    assert.ok(refused(await gate(a)));
    assert.equal(await gate(b), null);
  });

  it('"revoke all" kills B (and A), is admin-only and same-origin', async () => {
    const a = await mint(); const b = await mint('owner-login', 'github');
    // refused callers revoke nothing
    assert.equal((await revokeAllRoute.POST(fakeReq({ method: 'POST', headers: SAME }))).status, 401);
    assert.equal((await revokeAllRoute.POST(fakeReq({ method: 'POST', cookies: asCookie(a), headers: { 'sec-fetch-site': 'cross-site' } }))).status, 403);
    assert.equal(db.rows.filter((r) => r.revoked_at).length, 0, 'control: a refused call revokes nothing');
    assert.equal(await gate(b), null);
    // destructive: also needs step-up proof (control: without it nothing is revoked)
    const noStep = await revokeAllRoute.POST(fakeReq({ method: 'POST', cookies: asCookie(a), headers: SAME }));
    assert.equal(noStep.status, 403);
    assert.equal(noStep.body.error, 'step_up_required');
    assert.equal(db.rows.filter((r) => r.revoked_at).length, 0, 'control: no step-up revokes nothing');
    const r = await revokeAllRoute.POST(fakeReq({ method: 'POST', cookies: { ...asCookie(a), gt_admin_fresh: await freshFor(a) }, headers: SAME }));
    assert.equal(r.status, 200);
    assert.deepEqual({ ok: r.body.ok, revoked: r.body.revoked }, { ok: true, revoked: 2 });
    assert.ok(refused(await gate(a)));
    assert.ok(refused(await gate(b)));
  });

  it('a forged jti with a valid signature but no row is refused', async () => {
    const real = await mint('owner-login', 'github');
    assert.equal(await gate(real), null, 'control: a real session for the same login works');
    const forged = session.signSession('owner-login', SESSION_SECRET, 'ghost-' + crypto.randomBytes(8).toString('hex'), 'github');
    assert.ok(refused(await gate(forged)));
    const forgedPw = session.signSession('admin', SESSION_SECRET, 'ghost2', 'password');
    assert.ok(refused(await gate(forgedPw)));
  });

  it('a session row only vouches for its own subject and an unexpired row', async () => {
    const real = await mint('owner-login', 'github');
    const jti = db.rows[0].jti;
    assert.ok(refused(await gate(session.signSession('admin', SESSION_SECRET, jti, 'password'))), 'jti of another subject');
    db.rows[0].expires_at = new Date(Date.now() - 1000);
    assert.ok(refused(await gate(real)), 'expired row');
  });
});

describe('fail closed', () => {
  it('an unreadable store never grants admin and says "not checked"', async () => {
    const a = await mint();
    assert.equal(await gate(a), null, 'control: readable store, A works');
    const warnings = [];
    const orig = console.warn; console.warn = (...x) => warnings.push(x.join(' '));
    try {
      db.fail = true;
      assert.ok(refused(await gate(a)));
    } finally { console.warn = orig; }
    assert.ok(warnings.some((w) => /not checked/.test(w)), `logged: ${warnings.join(' | ')}`);
    db.fail = false;
    assert.equal(await gate(a), null, 'recovers when the store does');
  });

  it('with DATABASE_URL unset nothing is admin', async () => {
    const a = await mint();
    const url = process.env.DATABASE_URL; delete process.env.DATABASE_URL;
    const orig = console.warn; console.warn = () => {};
    try { assert.ok(refused(await gate(a))); } finally { console.warn = orig; process.env.DATABASE_URL = url; }
  });

  it('a token signed in the old shape (no session id) is refused', async () => {
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const payload = enc({ u: 'owner-login', exp: Math.floor(Date.now() / 1000) + 3600 });
    const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
    assert.ok(refused(await gate(`${payload}.${sig}`)));
  });

  it('login is refused (503, no cookie) when the session cannot be stored; stored, it sets the cookie', async () => {
    const login = () => authRoute.POST(fakeReq({ method: 'POST', body: { password: PASSWORD } }));
    const ok = await login();
    assert.equal(ok.status, 200);
    assert.equal(ok.setCookies.length, 1);
    assert.match(ok.setCookies[0], /^gatetest_admin_session=[^;]+; Max-Age=\d+; Path=\/; HttpOnly; SameSite=Lax/);
    assert.equal(await gate(ok.setCookies[0].split(';')[0].split('=').slice(1).join('=')), null, 'the issued cookie is a live session');
    const orig = console.warn; console.warn = () => {};
    try {
      db.fail = true;
      const down = await login();
      assert.equal(down.status, 503);
      assert.equal(down.setCookies.length, 0);
    } finally { console.warn = orig; }
  });
});

describe('the schema gate (ADR-003): a session that cannot be verified is never valid', () => {
  it('CONTROL PAIR - a current schema honours a session; a schema that is behind or unreadable denies it, with zero statements', async () => {
    const a = await mint();
    assert.equal(await gate(a), null, 'control: schema current, the session works');
    const orig = console.warn; console.warn = () => {};
    try {
      db.behind();
      db.queries.length = 0;
      assert.ok(refused(await gate(a)), 'schema behind: denied');
      assert.equal(await session.issueAdminSession('admin', 'password'), null, 'and no new session can be issued');
      assert.equal(db.queries.length, 0, 'zero statements against admin_sessions while the schema is behind');
      db.unreadable();
      assert.ok(refused(await gate(a)), 'ledger unreadable: denied');
      db.current();
      assert.equal(await gate(a), null, 'recovers when the schema is current');
    } finally { console.warn = orig; db.release(); }
  });

  it('no statement the store issues is DDL', async () => {
    const a = await mint();
    await gate(a);
    await store.revokeAdminSession(db.rows[0].jti);
    assert.ok(db.queries.length > 0 && db.queries.every((q) => !/^(CREATE|ALTER|DROP)\b/i.test(q.text)));
  });
});

describe('the retired credential and the server-to-server path', () => {
  it('the gt_admin password cookie is no longer accepted; the X-Admin-Token header still is', async () => {
    const legacy = crypto.createHmac('sha256', PASSWORD).update('gatetest-admin-v1').digest('hex');
    assert.ok(refused(await guard.requireAdminRouteAsync(fakeReq({ cookies: { gt_admin: legacy } }))));
    assert.equal(await guard.requireAdminRouteAsync(fakeReq({ headers: { 'x-admin-token': legacy } })), null);
    assert.equal(await auth.adminCredentialKindAsync(fakeReq({ headers: { 'x-admin-token': legacy } })), 'token');
  });

  it('logout also clears a leftover gt_admin cookie', async () => {
    const out = await authRoute.DELETE(fakeReq({ method: 'DELETE', cookies: asCookie(await mint()), headers: SAME }));
    assert.ok(out.setCookies.some((c) => /^gt_admin=; Max-Age=0/.test(c)));
  });

  it('cross-origin logout is refused and revokes nothing', async () => {
    const a = await mint();
    const out = await authRoute.DELETE(fakeReq({ method: 'DELETE', cookies: asCookie(a), headers: { 'sec-fetch-site': 'cross-site' } }));
    assert.equal(out.status, 403);
    assert.equal(await gate(a), null);
  });
});

describe('the store is parameterised and Postgres-only', () => {
  it('no jti or subject is spliced into a statement: values travel separately', async () => {
    const a = await mint('owner-login', 'github');
    await gate(a);
    await store.revokeAdminSession(db.rows[0].jti);
    for (const q of db.queries) {
      assert.ok(!q.text.includes(db.rows[0].jti) && !q.text.includes('owner-login'), q.text);
    }
    assert.ok(db.queries.some((q) => q.values.includes(db.rows[0].jti)), 'the jti was passed as a parameter');
  });

  it('the store source holds no module-level Map/Set of sessions (Forbidden #2)', () => {
    const src = read(path.join(LIB, 'admin-session-store.ts'));
    assert.doesNotMatch(src, /new (Map|Set)\(/);
    assert.doesNotMatch(src, /CREATE\s+(TABLE|INDEX)/i, 'the store runs no DDL (ADR-003): the migration runner owns admin_sessions');
    // The table moved to the baseline; the DDL-shape assertion moves with it (same operand name, same tokens).
    const baseline = read(path.join(WEB, 'migrations', 'schema', '0001_baseline.sql'));
    {
      const src = baseline;
      assert.match(src, /CREATE TABLE IF NOT EXISTS admin_sessions/);
      assert.match(src, /CREATE TABLE IF NOT EXISTS admin_sessions \(\s*jti TEXT PRIMARY KEY,\s*subject TEXT NOT NULL,\s*kind TEXT NOT NULL,\s*created_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\),\s*expires_at TIMESTAMPTZ NOT NULL,\s*revoked_at TIMESTAMPTZ\s*\)/);
      assert.match(src, /CREATE INDEX IF NOT EXISTS admin_sessions_subject_idx ON admin_sessions\(subject\)/);
    }
  });
});

describe('the step-up cookie is bound to the admin session it was minted in', () => {
  it('same session: works (control for the refusals below)', async () => {
    const a = await mint();
    assert.equal(await stepGate(a, await freshFor(a)), null);
  });

  it('a fresh cookie from session A is refused in session B (bad_signature), and B without one is refused', async () => {
    const a = await mint(); const b = await mint();
    const freshA = await freshFor(a);
    const r = await stepGate(b, freshA);
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'step_up_required');
    assert.equal(r.body.reason, 'bad_signature');
    assert.equal((await stepGate(b, undefined)).body.reason, 'missing');
    assert.equal(await stepGate(b, await freshFor(b)), null, 'control: B with its own cookie passes');
  });

  it('after revoke-all the old cookie is refused: the old session is 401 and a new session cannot reuse it', async () => {
    const a = await mint();
    const freshA = await freshFor(a);
    assert.equal(await stepGate(a, freshA), null);
    const r = await revokeAllRoute.POST(fakeReq({ method: 'POST', cookies: { ...asCookie(a), gt_admin_fresh: freshA }, headers: SAME }));
    assert.equal(r.status, 200);
    assert.ok(r.setCookies.some((c) => c.startsWith('gt_admin_fresh=;') && c.includes('Max-Age=0') && c.includes('Path=/api/admin')), 'the response also clears the cookie');
    assert.equal((await stepGate(a, freshA)).status, 401, 'the revoked session itself');
    const c = await mint();
    const reuse = await stepGate(c, freshA);
    assert.equal(reuse.status, 403);
    assert.equal(reuse.body.reason, 'bad_signature', 'a brand-new session cannot use the old cookie');
  });

  it('sign-out clears the cookie and ends the session it was bound to', async () => {
    const a = await mint();
    const freshA = await freshFor(a);
    const out = await authRoute.DELETE(fakeReq({ method: 'DELETE', cookies: { ...asCookie(a), gt_admin_fresh: freshA }, headers: SAME }));
    assert.equal(out.status, 200);
    assert.ok(out.setCookies.some((c) => c.startsWith('gt_admin_fresh=;') && c.includes('Max-Age=0')));
    assert.equal((await stepGate(a, freshA)).status, 401);
    assert.equal((await stepGate(await mint(), freshA)).body.reason, 'bad_signature');
  });

  it('a request with no session to bind to (no admin cookie) can neither mint nor use a fresh cookie', async () => {
    assert.equal(await session.adminStepUpBindingAsync(cookiesOf({})), null);
    assert.equal(stepUpLib.verifyFreshToken('1999999999.' + '0'.repeat(64), stepUpLib.freshKey(process.env), null).reason, 'no_session');
    assert.equal((await stepGate('not-a-session', 'x')).status, 401);
  });
});
