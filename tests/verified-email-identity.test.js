'use strict';
/**
 * A customer session whose e-mail is not verified is not that e-mail's account.
 *
 * The tenant key in this app is the session's e-mail (`e`); `ev` says the
 * sign-in provider verified it. Every reader and writer takes the address from
 * website/app/lib/verified-account(-core.js) and gets it only when ev === true.
 *
 * Every pair below is: a verified session for A sees / changes A's data; a
 * session whose `e` is A's address but is NOT verified (ev false, and a legacy
 * payload with no ev at all) sees none of it and changes none of it (zero
 * statements against the store); a verified session for B sees none of A's.
 * Part 2 drives the real sign-in callbacks and shows an unverified provider
 * address never leaves with ev: true.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const h = require('./helpers/verified-session-harness');

const { SECRET, ALICE, BOB, FakeResponse, loadTsRoute } = h;
const LIB = path.join(__dirname, '..', 'website', 'app', 'lib');
const core = require(path.join(LIB, 'verified-account-core.js'));

const ENV = {
  SESSION_SECRET: SECRET,
  GITHUB_CLIENT_ID: 'gh-id', GITHUB_CLIENT_SECRET: 'gh-secret',
  GOOGLE_CLIENT_ID: 'g-id', GOOGLE_CLIENT_SECRET: 'g-secret',
  GITLAB_CLIENT_ID: 'gl-id', GITLAB_CLIENT_SECRET: 'gl-secret',
  GLUECRON_OAUTH_CLIENT_ID: 'glc-id', GLUECRON_OAUTH_CLIENT_SECRET: 'glc-secret',
  NEXT_PUBLIC_BASE_URL: 'https://site.test',
  DATABASE_URL: 'postgres://fake/fake',
};
const savedEnv = {};
beforeEach(() => { for (const [k, v] of Object.entries(ENV)) { savedEnv[k] = process.env[k]; process.env[k] = v; } });
afterEach(() => { for (const k of Object.keys(ENV)) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; } });

// ---- 1. the one definition -------------------------------------------------
describe('accountOfSession: the verified account of a session payload', () => {
  const payload = (over) => ({ u: 'someone', e: 'Alice@Example.com ', exp: 9e9, a: 'tok', ...over });
  it('ev === true with an address: verified, lower-cased and trimmed, login and token carried', () => {
    assert.deepEqual(core.accountOfSession(payload({ ev: true })), { state: 'verified', email: ALICE, login: 'someone', accessToken: 'tok' });
  });
  it('control: ev false, ev absent, ev "true" (a string) and ev 1 are all unverified, and no address leaves', () => {
    for (const ev of [false, undefined, 'true', 1, null]) {
      const got = core.accountOfSession(payload({ ev }));
      assert.equal(got.state, 'unverified', `ev=${String(ev)}`);
      assert.ok(!('email' in got), 'an unverified account carries no e-mail');
    }
  });
  it('verified needs an address: ev true with no usable e is unverified; no session is signed_out', () => {
    assert.equal(core.accountOfSession(payload({ ev: true, e: '' })).state, 'unverified');
    assert.equal(core.accountOfSession(payload({ ev: true, e: 'not-an-address' })).state, 'unverified');
    assert.equal(core.accountOfSession(null).state, 'signed_out');
    assert.equal(core.accountOfSession(undefined).state, 'signed_out');
  });
});

// ---- 2. every mint path ----------------------------------------------------
describe('mint paths: a provider address that is not verified never leaves with ev: true', () => {
  const VICTIM = 'victim@example.com';
  const json = (body, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body });
  let realFetch;
  beforeEach(() => { realFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = realFetch; });

  function sessionFrom(res, cs) {
    const header = res.headers.get('set-cookie');
    if (!header) return null;
    return cs.verifyCustomerSession(header.split(';')[0].split('=').slice(1).join('='), SECRET);
  }

  /** Drive a real callback route; the claim store is the real one over a recording sql. */
  async function callback(routeRel, { cookies: cookieValues, fetchFn, withClaim = false }) {
    const cs = h.customerSession();
    const jar = h.jar(cookieValues);
    const { mocks } = h.sessionMocks(cs, jar);
    const sql = h.recordingSql();
    const claimServer = loadTsRoute('app/lib/scan-claim-server.ts', { './db': { getDb: () => sql } });
    for (const prefix of ['../../../lib/', '../../../../lib/']) {
      mocks[`${prefix}scan-claim-server`] = claimServer;
      mocks[`${prefix}admin-allowlist`] = { isAdminEmail: () => false };
      mocks[`${prefix}admin-session`] = { issueAdminSession: async () => null, buildAdminSessionCookieHeader: () => '' };
    }
    globalThis.fetch = fetchFn;
    const route = loadTsRoute(routeRel, mocks);
    const res = await route.GET({ url: 'https://site.test/cb?code=c&state=s' });
    return { res, session: sessionFrom(res, cs), sql, jar, claimServer };
  }

  const github = (profile, emails) => async (url) => {
    if (String(url).includes('login/oauth/access_token')) return json({ access_token: 'gho_x' });
    if (String(url).endsWith('/user/emails')) return json(emails);
    if (String(url).endsWith('/user')) return json(profile);
    throw new Error(`unexpected fetch ${url}`);
  };
  const ghCookies = { gh_oauth_state: 's' };

  it('GitHub: a public address GitHub lists as unverified -> ev not true', async () => {
    const { session } = await callback('app/api/auth/callback/route.ts', {
      cookies: ghCookies, fetchFn: github({ login: 'mallory', email: VICTIM }, [{ email: VICTIM, primary: true, verified: false }]),
    });
    assert.equal(session.e, VICTIM);
    assert.notEqual(session.ev, true);
  });
  it('GitHub: no public address, only an unverified listed one -> ev not true', async () => {
    const { session } = await callback('app/api/auth/callback/route.ts', {
      cookies: ghCookies, fetchFn: github({ login: 'mallory', email: null }, [{ email: VICTIM, primary: false, verified: false }]),
    });
    assert.equal(session.e, VICTIM);
    assert.notEqual(session.ev, true);
  });
  it('GitHub: the e-mail list could not be read, only the public address is known -> ev not true', async () => {
    const { session } = await callback('app/api/auth/callback/route.ts', {
      cookies: ghCookies, fetchFn: github({ login: 'mallory', email: VICTIM }, { message: 'Not Found' }),
    });
    assert.notEqual(session.ev, true);
  });
  it('control: the main customer path (a verified address) is ev true, and the pending claim is saved for it', async () => {
    const claimLib = require(path.join(LIB, 'scan-claim.js'));
    const claim = { kind: 'claim', scanId: 'scn_0123456789abcdef01', repoUrl: 'https://github.com/a/b', scannedAt: new Date().toISOString(), modulesRun: [] };
    const signed = claimLib.signClaim(claim, SECRET);
    for (const [profile, emails] of [
      [{ login: 'alice', email: ALICE }, [{ email: ALICE, primary: true, verified: true }]],
      [{ login: 'alice', email: null }, [{ email: ALICE, primary: true, verified: true }, { email: VICTIM, verified: false }]],
    ]) {
      const { session, sql, jar } = await callback('app/api/auth/callback/route.ts', {
        cookies: { ...ghCookies, gatetest_claim: signed }, fetchFn: github(profile, emails),
      });
      assert.equal(session.e, ALICE);
      assert.equal(session.ev, true);
      assert.equal(session.a, 'gho_x', 'the repository token still rides in the session');
      assert.ok(h.touched(sql, ALICE), 'the verified sign-in saved the claim for its address');
      assert.ok(jar.deleted.includes('gatetest_claim'), 'and cleared the cookie');
    }
  });
  it('GitHub: an unverified sign-in saves NOTHING and keeps the claim pending', async () => {
    const claimLib = require(path.join(LIB, 'scan-claim.js'));
    const claim = { kind: 'claim', scanId: 'scn_0123456789abcdef01', repoUrl: 'https://github.com/a/b', scannedAt: new Date().toISOString(), modulesRun: [] };
    const { sql, jar } = await callback('app/api/auth/callback/route.ts', {
      cookies: { ...ghCookies, gatetest_claim: claimLib.signClaim(claim, SECRET) },
      fetchFn: github({ login: 'mallory', email: VICTIM }, [{ email: VICTIM, primary: true, verified: false }]),
    });
    assert.equal(sql.calls.length, 0, 'no statement against the store');
    assert.ok(!jar.deleted.includes('gatetest_claim'), 'the claim cookie stays until a verified sign-in');
  });

  const google = (user) => async (url) => {
    if (String(url).includes('oauth2.googleapis.com/token')) return json({ access_token: 'ya29' });
    if (String(url).includes('userinfo')) return json(user);
    throw new Error(`unexpected fetch ${url}`);
  };
  const gCookies = { goog_oauth_state: 's' };
  it('Google: verified_email false, absent or "true" (a string) -> ev not true; true -> ev true', async () => {
    for (const verified of [false, undefined, 'true']) {
      const { session } = await callback('app/api/auth/google/callback/route.ts', {
        cookies: gCookies, fetchFn: google({ email: VICTIM, name: 'M', verified_email: verified }),
      });
      assert.notEqual(session.ev, true, `verified_email=${String(verified)}`);
    }
    const ok = await callback('app/api/auth/google/callback/route.ts', { cookies: gCookies, fetchFn: google({ email: ALICE, name: 'A', verified_email: true }) });
    assert.equal(ok.session.ev, true);
    const oidc = await callback('app/api/auth/google/callback/route.ts', { cookies: gCookies, fetchFn: google({ email: ALICE, name: 'A', email_verified: true }) });
    assert.equal(oidc.session.ev, true);
  });

  const gluecron = (user) => async (url) => {
    if (String(url).includes('/.well-known/')) return { ok: false, status: 404, json: async () => ({}) };
    if (String(url).includes('/oauth/token')) return json({ access_token: 'glc_x' });
    if (String(url).includes('/oauth/userinfo')) return json(user);
    throw new Error(`unexpected fetch ${url}`);
  };
  it('Gluecron: an unverified address signs nobody in (no session cookie at all); a verified one is ev true', async () => {
    const { pkcePair } = require(path.join(LIB, 'gluecron-oauth.js'));
    const cookies = { glc_oauth_state: 's', glc_oauth_pkce: pkcePair().verifier };
    for (const verified of [false, undefined]) {
      const { session, res } = await callback('app/api/auth/gluecron/callback/route.ts', {
        cookies, fetchFn: gluecron({ login: 'm', email: VICTIM, email_verified: verified }),
      });
      assert.equal(session, null, 'no session is issued');
      assert.match(res.headers.get('location'), /gluecron_email_unverified/);
    }
    const ok = await callback('app/api/auth/gluecron/callback/route.ts', { cookies, fetchFn: gluecron({ login: 'a', email: ALICE, email_verified: true }) });
    assert.equal(ok.session.ev, true);
  });

  it('GitLab (no verification signal is read): ev is never true, so the session is unverified wherever it is used', async () => {
    const { session } = await callback('app/api/auth/gitlab/callback/route.ts', {
      cookies: { gl_oauth_state: 's' },
      fetchFn: async (url) => (String(url).includes('/oauth/token') ? json({ access_token: 'glpat' }) : json({ username: 'm', email: VICTIM, public_email: VICTIM, confirmed_at: '2020-01-01T00:00:00Z' })),
    });
    assert.equal(session.e, VICTIM);
    assert.notEqual(session.ev, true);
  });

  it('e-mail + password: a session is minted only for a verified customer, with ev true', async () => {
    const pwCore = require(path.join(LIB, 'password-auth-core.js'));
    const customer = (verifiedAt) => ({ id: 'c1', email: ALICE, github_login: null, password_hash: null, email_verified_at: verifiedAt });
    const hash = await pwCore.hashPassword('correct horse battery staple 9');
    const store = (c) => ({
      countFailures: async () => 0, recordFailure: async () => {}, clearFailures: async () => {},
      findCustomerByEmail: async () => ({ ...c, password_hash: hash }), insertToken: async () => {}, invalidateTokens: async () => {},
    });
    const unverified = await pwCore.login({ store: store(customer(null)), email: ALICE, password: 'correct horse battery staple 9', ip: '1.1.1.1' });
    assert.equal(unverified.ok, false);
    assert.equal(unverified.code, 'unverified');
    assert.equal(unverified.customer, undefined, 'no customer, so no cookie can be signed');
    const verified = await pwCore.login({ store: store(customer(new Date())), email: ALICE, password: 'correct horse battery staple 9', ip: '1.1.1.1' });
    assert.equal(verified.ok, true);
    const cs = h.customerSession();
    const http = loadTsRoute('app/lib/password-auth-http.ts', {
      'next/server': { NextResponse: FakeResponse, NextRequest: class {} },
      './customer-session': cs,
      './auth-features': { PASSWORD_AUTH_ENABLED: true },
      './db': { getDb: () => ({}) },
    });
    const cookie = http.signInCookie(verified.customer);
    const session = cs.verifyCustomerSession(cookie.split(';')[0].split('=').slice(1).join('='), SECRET);
    assert.equal(session.ev, true);
    assert.equal(session.e, ALICE);
  });

  it('control: signCustomerSession without the flag mints no ev (the default is unverified)', () => {
    const cs = h.customerSession();
    const token = cs.signCustomerSession('x', ALICE, SECRET, 'tok');
    assert.equal(cs.verifyCustomerSession(token, SECRET).ev, undefined);
    assert.equal(cs.verifyCustomerSession(cs.signCustomerSession('x', ALICE, SECRET, 'tok', true), SECRET).ev, true);
  });
});

// ---- 3. every reader and writer -------------------------------------------
const KINDS = ['unverified', 'legacy'];

describe('GET/POST /api/dashboard', () => {
  function route(kind, email, { rows = [] } = {}) {
    const cs = h.customerSession();
    const jar = h.jar(kind ? { gatetest_customer: h.mint(cs, kind, email) } : {});
    const { mocks } = h.sessionMocks(cs, jar);
    const sql = h.recordingSql((text, values) => (text.includes('FROM scans') && values.includes(ALICE) ? rows : []));
    return {
      sql,
      POST: loadTsRoute('app/api/dashboard/route.ts', {
        ...mocks,
        '@/app/lib/password-auth-http': { csrfOk: () => true },
        '../../lib/db': { getDb: () => sql },
        '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      }).POST,
    };
  }
  const scan = { id: 's1', repo_url: 'https://github.com/alice/w', status: 'completed', score: 90, results: {} };

  it('a verified session for A reads A\'s scans', async () => {
    const r = route('verified', ALICE, { rows: [scan] });
    const res = await r.POST(h.request({}));
    assert.equal(res.status, 200);
    assert.equal(res.body.scans.length, 1);
    assert.ok(h.touched(r.sql, ALICE));
  });
  it('a session whose e is A but is NOT verified (ev false, or no ev) reads nothing: 403 email_not_verified, zero statements', async () => {
    for (const kind of KINDS) {
      const r = route(kind, ALICE, { rows: [scan] });
      const res = await r.POST(h.request({}));
      assert.equal(res.status, 403, kind);
      assert.equal(res.body.code, 'email_not_verified');
      assert.equal(r.sql.calls.length, 0, `${kind}: no statement ran`);
    }
  });
  it('a verified session for B sees none of A\'s; signed out is still 401', async () => {
    const r = route('verified', BOB, { rows: [scan] });
    const res = await r.POST(h.request({}));
    assert.equal(res.status, 200);
    assert.equal(res.body.scans.length, 0);
    assert.ok(!h.touched(r.sql, ALICE));
    assert.equal((await route(null).POST(h.request({}))).status, 401);
  });
});

describe('GET /api/dashboard/usage', () => {
  function route(kind, email) {
    const cs = h.customerSession();
    const jar = h.jar(kind ? { gatetest_customer: h.mint(cs, kind, email) } : {});
    const { mocks } = h.sessionMocks(cs, jar);
    const seen = [];
    const GET = loadTsRoute('app/api/dashboard/usage/route.ts', {
      ...mocks,
      '@/app/lib/db': { getDb: () => ({}) },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/usage-ledger': { handleUsageRequest: async (a) => { seen.push(a.auth.key.customer_email); return { status: 200, body: { summary: {} } }; } },
    }).GET;
    return { GET, seen };
  }
  const req = () => ({ nextUrl: new URL('https://site.test/api/dashboard/usage'), headers: new Headers() });
  it('verified A: the meter is read under A; unverified e=A: 403 and the ledger is never asked; verified B: B only', async () => {
    const a = route('verified', ALICE);
    assert.equal((await a.GET(req())).status, 200);
    assert.deepEqual(a.seen, [ALICE]);
    for (const kind of KINDS) {
      const u = route(kind, ALICE);
      const res = await u.GET(req());
      assert.equal(res.status, 403, kind);
      assert.equal(res.body.code, 'email_not_verified');
      assert.deepEqual(u.seen, [], `${kind}: the ledger was not asked`);
    }
    const b = route('verified', BOB);
    await b.GET(req());
    assert.deepEqual(b.seen, [BOB]);
    assert.equal((await route(null).GET(req())).status, 401);
  });
});

describe('POST/GET /api/scans/claim', () => {
  const SCAN = 'scn_0123456789abcdef01';
  const result = { scanId: SCAN, repo_url: 'https://github.com/alice/w', scannedAt: new Date().toISOString(), healthScore: 90 };
  const claimLib = require(path.join(LIB, 'scan-claim.js'));
  function route(kind, email, { cookies = {} } = {}) {
    const cs = h.customerSession();
    const jar = h.jar({ ...(kind ? { gatetest_customer: h.mint(cs, kind, email) } : {}), ...cookies });
    const { mocks } = h.sessionMocks(cs, jar);
    const saved = new Set();
    const sql = h.recordingSql((text, values) => {
      if (text.includes('INSERT INTO scans')) saved.add(values[0]);
      if (text.includes('SELECT id FROM scans')) return saved.has(values[0]) || values[0] === claimLib.claimRowId(SCAN, ALICE) ? [{ id: values[0] }] : [];
      return [];
    });
    const claimServer = loadTsRoute('app/lib/scan-claim-server.ts', { './db': { getDb: () => sql } });
    const mod = loadTsRoute('app/api/scans/claim/route.ts', {
      ...mocks,
      '@/app/lib/adoption-track': { trackFunnel: async () => {} },
      '@/app/lib/password-auth-http': { csrfOk: () => true, sessionSecret: () => SECRET },
      '@/app/lib/scan-claim-server': claimServer,
      '@/app/lib/share-token': { verifyShare: () => ({ result }) },
    });
    return { sql, POST: () => mod.POST(h.request({ body: { t: 'x' } })), GET: () => mod.GET(h.request({ url: `https://site.test/api/scans/claim?id=${SCAN}`, cookie: undefined })) };
  }
  // GET reads cookies() for the pending claim; the jar above answers it.
  it('POST: verified A saves a row keyed to A', async () => {
    const r = route('verified', ALICE);
    const res = await r.POST();
    assert.equal(res.status, 200);
    assert.equal(res.body.state, 'saved');
    assert.ok(h.touched(r.sql, ALICE));
  });
  it('POST: a session with e = A that is NOT verified writes nothing: 403, zero statements, no pending cookie', async () => {
    for (const kind of KINDS) {
      const r = route(kind, ALICE);
      const res = await r.POST();
      assert.equal(res.status, 403, kind);
      assert.equal(res.body.state, 'email_not_verified');
      assert.equal(r.sql.calls.length, 0, `${kind}: zero statements`);
      assert.equal(res.headers.get('set-cookie'), null);
    }
  });
  it('POST: verified B writes a row for B only; signed out keeps the claim pending (cookie, no write)', async () => {
    const b = route('verified', BOB);
    assert.equal((await b.POST()).status, 200);
    assert.ok(h.touched(b.sql, BOB) && !h.touched(b.sql, ALICE));
    const anon = route(null);
    const res = await anon.POST();
    assert.equal(res.body.state, 'pending');
    assert.match(res.headers.get('set-cookie'), /^gatetest_claim=/);
    assert.equal(anon.sql.calls.length, 0);
  });
  it('GET: A (verified) learns A\'s row state; unverified e=A is told 403 with zero statements; B sees not_saved for the same scan', async () => {
    const a = await route('verified', ALICE).GET();
    assert.equal(a.status, 200);
    assert.equal(a.body.state, 'saved');
    for (const kind of KINDS) {
      const r = route(kind, ALICE);
      const res = await r.GET();
      assert.equal(res.status, 403, kind);
      assert.equal(res.body.state, 'email_not_verified');
      assert.equal(r.sql.calls.length, 0, `${kind}: zero statements`);
    }
    const b = await route('verified', BOB).GET();
    assert.equal(b.body.state, 'not_saved');
    assert.equal((await route(null).GET()).status, 401);
  });
});

describe('saveClaimOnSignIn (the sign-in writer)', () => {
  const claimLib = require(path.join(LIB, 'scan-claim.js'));
  const claim = { kind: 'claim', scanId: 'scn_0123456789abcdef01', repoUrl: 'https://github.com/alice/w', scannedAt: new Date().toISOString(), modulesRun: [], score: 1, summary: 's' };
  const cookie = claimLib.signClaim(claim, SECRET);
  const server = (sql) => loadTsRoute('app/lib/scan-claim-server.ts', { './db': { getDb: () => sql } });
  it('a verified address saves the claim; an unverified one writes nothing and says so; no claim is "none"', async () => {
    const ok = h.recordingSql();
    assert.equal(await server(ok).saveClaimOnSignIn(cookie, ALICE, true, SECRET), 'saved');
    assert.ok(h.touched(ok, ALICE));
    const un = h.recordingSql();
    assert.equal(await server(un).saveClaimOnSignIn(cookie, ALICE, false, SECRET), 'unverified');
    assert.equal(await server(un).saveClaimOnSignIn(cookie, ALICE, undefined, SECRET), 'unverified', 'a missing flag is not verified');
    assert.equal(un.calls.length, 0);
    assert.equal(await server(un).saveClaimOnSignIn(undefined, ALICE, true, SECRET), 'none');
  });
});

describe('GET/POST /api/account/notifications', () => {
  function route(kind, email) {
    const cs = h.customerSession();
    const jar = h.jar(kind ? { gatetest_customer: h.mint(cs, kind, email) } : {});
    const { mocks } = h.sessionMocks(cs, jar);
    const sql = h.recordingSql((text, values) => (text.includes('SELECT release_emails_opt_in') && values.includes(ALICE) ? [{ release_emails_opt_in: true }] : []));
    const mod = loadTsRoute('app/api/account/notifications/route.ts', {
      ...mocks,
      '@/app/lib/password-auth-http': { csrfOk: () => true },
      '@/app/lib/db': { getDb: () => sql },
      '@/app/lib/release-notifier': { ensureSchema: async () => {}, verifyUnsubscribeToken: () => null },
    });
    return { sql, GET: () => mod.GET(), POST: (body) => mod.POST({ json: async () => body, headers: new Headers() }) };
  }
  it('verified A reads and changes A\'s preference; verified B reads B\'s own (not A\'s)', async () => {
    const a = route('verified', ALICE);
    assert.equal((await a.GET()).body.releaseEmailsOptIn, true);
    assert.equal((await a.POST({ optIn: false })).status, 200);
    assert.ok(a.sql.calls.some((c) => c.text.includes('INSERT INTO customers') && c.values.includes(ALICE)));
    const b = route('verified', BOB);
    assert.equal((await b.GET()).body.releaseEmailsOptIn, false);
    assert.ok(!h.touched(b.sql, ALICE));
  });
  it('unverified e=A can neither read nor change it: 403, zero statements', async () => {
    for (const kind of KINDS) {
      const r = route(kind, ALICE);
      const got = await r.GET();
      const set = await r.POST({ optIn: true });
      assert.equal(got.status, 403, kind);
      assert.equal(set.status, 403, kind);
      assert.equal(got.body.code, 'email_not_verified');
      assert.equal(r.sql.calls.length, 0, `${kind}: zero statements`);
    }
    assert.equal((await route(null).GET()).status, 401);
  });
});

describe('GET /api/github/callback (installation linked to the session e-mail)', () => {
  async function linked(kind, email) {
    const cs = h.customerSession();
    const jar = h.jar(kind ? { gatetest_customer: h.mint(cs, kind, email, { login: 'alice', token: 'gho_alice' }) } : {});
    const { mocks } = h.sessionMocks(cs, jar);
    const persisted = [];
    const mod = loadTsRoute('app/api/github/callback/route.ts', {
      ...mocks,
      '../../../lib/db': { getDb: () => ({}) },
      '../../../lib/adoption-track': { trackInstallation: async () => {}, installationIdOf: (v) => v },
      '../../../lib/site-url': { siteUrl: (p) => `https://site.test${p}` },
      '../../../lib/installation-store': { ensureInstallationsTable: async () => {}, persistInstallation: async (o) => { persisted.push(o); } },
      '../../../lib/github-app': {
        githubApi: async () => ({ status: 200, data: { installations: [{ id: 77 }] } }),
        createAppJwt: () => 'jwt',
      },
      '../../../lib/adoption-ref': { makeInstallationInspector: () => async () => ({ verdict: 'verified', accountLogin: 'alice' }) },
    });
    process.env.DATABASE_URL = 'postgres://fake/fake';
    await mod.GET({ nextUrl: new URL('https://site.test/api/github/callback?installation_id=77&setup_action=update'), headers: new Headers() });
    return persisted[0];
  }
  it('verified A links the installation to A\'s address and login', async () => {
    const p = await linked('verified', ALICE);
    assert.equal(p.customerEmail, ALICE);
    assert.equal(p.customerLogin, 'alice');
  });
  it('unverified e=A: the installation is NOT linked to A\'s address (the GitHub login, proven by the token, still links)', async () => {
    for (const kind of KINDS) {
      const p = await linked(kind, ALICE);
      assert.equal(p.customerEmail, null, kind);
      assert.equal(p.customerLogin, 'alice', kind);
    }
  });
});

describe('POST /api/chat and /api/chat/rating (the support agent\'s owner key and reply-to)', () => {
  function chat(kind, email) {
    const cs = h.customerSession();
    const jar = h.jar({});
    const { mocks } = h.sessionMocks(cs, jar);
    const seen = [];
    const mod = loadTsRoute('app/api/chat/route.ts', {
      ...mocks,
      '@/app/lib/password-auth-http': { csrfOk: () => true },
      '@/app/lib/db': { getDb: () => ({}) },
      '@/app/lib/support/chat-handler': { supportAgentEnabled: () => true, handleChat: async (a) => { seen.push(a.session); return { status: 200, body: { text: 'ok' } }; } },
    });
    const cookie = kind ? h.mint(cs, kind, email) : undefined;
    return { seen, POST: () => mod.POST(h.request({ cookie, body: { message: 'hi' } })) };
  }
  it('chat: a verified session carries its address; an unverified e=A is anonymous (A\'s conversations and facts are not keyed by it)', async () => {
    const a = chat('verified', ALICE); await a.POST();
    assert.deepEqual(a.seen, [{ email: ALICE }]);
    for (const kind of KINDS) {
      const u = chat(kind, ALICE); await u.POST();
      assert.deepEqual(u.seen, [null], kind);
    }
    const b = chat('verified', BOB); await b.POST();
    assert.deepEqual(b.seen, [{ email: BOB }]);
  });
  function rating(kind, email) {
    const cs = h.customerSession();
    const { mocks } = h.sessionMocks(cs, h.jar({}));
    const owners = [];
    const mod = loadTsRoute('app/api/chat/rating/route.ts', {
      ...mocks,
      '@/app/lib/password-auth-http': { csrfOk: () => true },
      '@/app/lib/db': { getDb: () => ({}) },
      '@/app/lib/support/chat-handler': { supportAgentEnabled: () => true },
      '@/app/lib/support/store': { RATINGS: ['up', 'down'], ensureSupportSchema: async () => {}, ownerKeyFor: (e) => (e ? `u:${e}` : null), rateConversation: async (_s, r) => { owners.push(r.ownerKey); return true; } },
    });
    const cookie = kind ? h.mint(cs, kind, email) : undefined;
    return { owners, POST: () => mod.POST(h.request({ cookie, body: { conversationId: 'c1', rating: 'up' } })) };
  }
  it('rating: only a verified address owns a conversation; unverified e=A rates as anonymous', async () => {
    const a = rating('verified', ALICE); await a.POST();
    assert.deepEqual(a.owners, [`u:${ALICE}`]);
    for (const kind of KINDS) {
      const u = rating(kind, ALICE); await u.POST();
      assert.deepEqual(u.owners, [null], kind);
    }
  });
});

describe('POST /api/auth/password/change', () => {
  function route(kind, email) {
    const cs = h.customerSession();
    const jar = h.jar(kind ? { gatetest_customer: h.mint(cs, kind, email) } : {});
    const { mocks } = h.sessionMocks(cs, jar);
    const changed = [];
    const mod = loadTsRoute('app/api/auth/password/change/route.ts', {
      ...mocks,
      '@/app/lib/password-auth-core': { change: async (a) => { changed.push(a.email); return { ok: true, status: 200, code: 'changed' }; } },
      '@/app/lib/password-auth-http': {
        answer: (_form, result) => result, csrfOk: () => true, passwordAuthEnabled: () => true,
        readFields: async () => ({ fields: { current_password: 'x', new_password: 'y' }, form: false }),
        store: () => ({}), CSRF_FAIL: { ok: false, status: 403, code: 'csrf' }, UNAVAILABLE: { ok: false, status: 404, code: 'unavailable' },
      },
      '@/app/lib/verified-account': mocks['@/app/lib/verified-account'],
    });
    return { changed, POST: () => mod.POST({ headers: new Headers() }) };
  }
  it('verified A changes A\'s password row; unverified e=A is refused 403 and the store is never reached', async () => {
    const a = route('verified', ALICE);
    assert.equal((await a.POST()).code, 'changed');
    assert.deepEqual(a.changed, [ALICE]);
    for (const kind of KINDS) {
      const u = route(kind, ALICE);
      const res = await u.POST();
      assert.equal(res.status, 403, kind);
      assert.equal(res.code, 'email_not_verified');
      assert.deepEqual(u.changed, [], kind);
    }
    const b = route('verified', BOB);
    await b.POST();
    assert.deepEqual(b.changed, [BOB]);
    assert.equal((await route(null).POST()).status, 401);
  });
});

describe('requireRepoTenant (the reference, now on the same helper)', () => {
  function tenant(kind, email) {
    const cs = h.customerSession();
    const jar = h.jar(kind ? { gatetest_customer: h.mint(cs, kind, email) } : {});
    const sql = h.recordingSql();
    process.env.SESSION_SECRET = SECRET;
    const mod = loadTsRoute('app/lib/repo-tenant-http.ts', {
      'next/server': { NextResponse: FakeResponse },
      'next/headers': { cookies: jar.cookies },
      './db': { getDb: () => sql },
      './github-app': { githubApi: async () => ({}) },
      './customer-session': cs,
      './repo-ownership': { customerOwnsRepo: async (o) => ({ state: o.email === ALICE ? 'owned' : 'not_owned' }) },
    });
    return mod.requireRepoTenant('https://github.com/alice/w');
  }
  it('verified A owns it; unverified e=A is 403 (verified e-mail required); verified B is 403; signed out 401', async () => {
    assert.equal((await tenant('verified', ALICE)).ok, true);
    for (const kind of KINDS) {
      const r = await tenant(kind, ALICE);
      assert.equal(r.ok, false);
      assert.equal(r.response.status, 403, kind);
      assert.equal(r.response.body.error, 'verified e-mail required');
    }
    assert.equal((await tenant('verified', BOB)).response.status, 403);
    assert.equal((await tenant(null)).response.status, 401);
  });
});

describe('POST /api/scan/fix: the usage-ledger identity a session contributes', () => {
  const fs = require('node:fs');
  const ledger = require(path.join(LIB, 'usage-ledger.js'));
  const routeSrc = fs.readFileSync(path.join(LIB, '..', 'api', 'scan', 'fix', 'route.ts'), 'utf8');

  /** The account of a real signed cookie, then the route's own decision, then the real ledger key. */
  function keyFor(kind, email, { paymentEmail = null } = {}) {
    const cs = h.customerSession();
    const { va } = h.sessionMocks(cs, h.jar({}));
    const account = va.accountFromToken(h.mint(cs, kind, email), SECRET);
    const ledgerEmail = va.ledgerEmailFromAccount(account, paymentEmail);
    // The route calls resolveAccountKey with exactly these ids (route.ts, both call sites).
    return ledger.resolveAccountKey({ email: ledgerEmail, stripeCustomerId: 'cus_PAYER', checkoutSessionId: 'cs_test_PAID', fallback: null });
  }
  const emailKey = (e) => ledger.accountKeyForEmail(e);

  it('a verified session\'s ledger identity is its e-mail (the same key every other door uses)', () => {
    assert.equal(keyFor('verified', ALICE), emailKey(ALICE));
  });
  it('an unverified session with the same address is NOT recorded under that address: it gets the payer\'s Stripe customer identity', () => {
    for (const kind of KINDS) {
      const key = keyFor(kind, ALICE);
      assert.notEqual(key, emailKey(ALICE), kind);
      assert.equal(key, 'stripe:cus_PAYER', kind);
    }
  });
  it('control: with no Stripe customer it falls to the checkout session id, never to the address', () => {
    const cs = h.customerSession();
    const { va } = h.sessionMocks(cs, h.jar({}));
    const account = va.accountFromToken(h.mint(cs, 'unverified', ALICE), SECRET);
    const key = ledger.resolveAccountKey({ email: va.ledgerEmailFromAccount(account, null), checkoutSessionId: 'cs_test_PAID' });
    assert.equal(key, 'checkout:cs_test_PAID');
  });
  it('the checkout e-mail stays canonical for both kinds; verified B contributes B, never A', () => {
    assert.equal(keyFor('verified', BOB, { paymentEmail: ALICE }), emailKey(ALICE));
    assert.equal(keyFor('unverified', BOB, { paymentEmail: ALICE }), emailKey(ALICE));
    assert.equal(keyFor('verified', BOB), emailKey(BOB));
    assert.notEqual(keyFor('verified', BOB), emailKey(ALICE));
  });
  it('the route\'s only session-derived ledger input is that decision; budget caps and BYOK read nothing from the session e-mail', () => {
    assert.match(routeSrc, /ledgerEmail = ledgerEmailFromAccount\(account, ledgerEmail\);/);
    const assignments = routeSrc.match(/\bledgerEmail = /g) || [];
    assert.equal(assignments.length, 3, 'payment, hosted-MCP and the session helper are the only writers');
    const reads = routeSrc.match(/email: ledgerEmail/g) || [];
    assert.equal(reads.length, 2, 'ledgerEmail is read only inside the two resolveAccountKey calls');
    for (const line of routeSrc.split('\n')) {
      if (/byokKey|BudgetTracker|budget|tier/i.test(line) && /ledgerEmail/.test(line)) assert.fail(`budget/BYOK/tier logic touches the session identity: ${line.trim()}`);
    }
  });
});
