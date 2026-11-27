'use strict';

/**
 * AUDIT-4 (B): the admin's own Repo Scan answered 402 "Missing sessionId".
 *
 * The /admin pages and requireAdminRouteAsync accept TWO answers to "who is the
 * admin" (getAdminLoginFromCookiesAsync): the admin session cookie, and a
 * customer sign-in whose verified e-mail is on the allowlist. The public
 * mutating routes (/api/scan/run, /api/scan/fix) asked only the first
 * (isAdminRequestSameOriginAsync), so an admin signed in through the customer
 * sign-in saw the tab render and was then charged like an anonymous visitor.
 * The same route also located the repository with unanchored substring regexes
 * ("gluecron.com/..." anywhere in the URL).
 *
 * Handler level: the real POST of app/api/scan/run/route.ts with the real
 * admin-auth chain; only the network, Stripe and the engine are doubled.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { loadTsRoute, WEB } = require('./helpers/load-ts-route');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { fakeAdminSessionDb } = require('./helpers/admin-session-db');

const LIB = path.join(WEB, 'app', 'lib');
const HOST = 'gatetest.example';
const ADMIN_EMAIL = 'owner@example.test';
const SECRET = 'repo-scan-test-' + crypto.randomBytes(6).toString('hex');
const PASSWORD = 'pw-' + crypto.randomBytes(6).toString('hex');

let post, customerCookie, emailAdminCookie, adminCookie, calls, saved;
const KEYS = ['SESSION_SECRET', 'GATETEST_ADMIN_EMAILS', 'GATETEST_ADMIN_USERNAMES', 'GATETEST_ADMIN_PASSWORD', 'NEXT_PUBLIC_BASE_URL', 'DATABASE_URL', 'STRIPE_SECRET_KEY'];

function req({ cookies = {}, headers = {}, body }) {
  return {
    headers: new Headers({ 'sec-fetch-site': 'same-origin', origin: `https://${HOST}`, host: HOST, ...headers }),
    cookies: { get: (n) => (Object.prototype.hasOwnProperty.call(cookies, n) ? { name: n, value: cookies[n] } : undefined) },
    json: async () => body,
  };
}

before(async () => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  process.env.SESSION_SECRET = SECRET;
  process.env.GATETEST_ADMIN_EMAILS = ADMIN_EMAIL;
  delete process.env.GATETEST_ADMIN_USERNAMES;
  process.env.GATETEST_ADMIN_PASSWORD = PASSWORD;
  process.env.NEXT_PUBLIC_BASE_URL = `https://${HOST}`;
  process.env.DATABASE_URL = 'postgres://fake';
  delete process.env.STRIPE_SECRET_KEY;

  const policy = require(path.join(LIB, 'password-auth-policy.js'));
  const { siteUrl } = require(path.join(LIB, 'site-url.js'));
  const csrfOk = (r) => policy.checkSameOrigin({
    origin: r.headers.get('origin'), secFetchSite: r.headers.get('sec-fetch-site'), host: r.headers.get('host'),
    forwardedHost: r.headers.get('x-forwarded-host'), forwardedProto: r.headers.get('x-forwarded-proto'),
  }, siteUrl()).ok;
  const db = fakeAdminSessionDb();
  const origin = loadTsTree('app/lib/admin-auth-origin.ts', { './db': db.module, './password-auth-http': { csrfOk } });
  const session = loadTsTree('app/lib/admin-session.ts', { './db': db.module });
  const cs = loadTsTree('app/lib/customer-session.ts', {});
  customerCookie = (email, verified) => ({ [cs.CUSTOMER_COOKIE_NAME]: cs.signCustomerSession('someone', email, SECRET, undefined, verified) });
  emailAdminCookie = { [session.SESSION_COOKIE_NAME]: (await session.issueAdminSession(ADMIN_EMAIL, 'email')).token };
  adminCookie = { [session.SESSION_COOKIE_NAME]: (await session.issueAdminSession('admin', 'password')).token };

  calls = [];
  post = loadTsRoute('app/api/scan/run/route.ts', {
    'next/server': { NextResponse: { json: (body, init) => ({ status: (init && init.status) || 200, body }) } },
    '@/app/lib/admin-auth-origin': origin,
    '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
    '@/app/lib/gluecron-client': {
      resolveRepoAuth: async (owner, repo) => { calls.push({ owner, repo }); return { token: null, source: 'none', error: 'test double' }; },
      loadRepoFiles: async () => { throw new Error('test double: no repository'); },
      isRepoNotFound: () => false,
      isGitHostReadError: () => false,
    },
    // The paid-session wrappers are for a purchased run; an admin run (the exempt path under test) must never reach them.
    '@/app/lib/paid-run-http': { bindPaidSession: () => { throw new Error('admin run reached the paid-session binding'); }, claimPaidRun: () => { throw new Error('admin run claimed a paid session'); }, settlePaidRun: () => { throw new Error('admin run settled a paid session'); } },
    '@/app/lib/customer-repo-credential': { readCredentialOrAnonymous: () => { throw new Error('admin run asked for a customer credential'); } },
    '@/app/lib/scan-engine-dispatch': { runEngineForTier: async () => ({}), CLI_ENGINE_TIERS: new Set() },
    '@/app/lib/scan-modules': { TIERS: { quick: { modules: [] } } },
    '@/app/lib/server-spend-guard': { withPaidRun: (_p, fn) => fn() },
    '@/app/lib/gluecron-callback': { sendGluecronCallback: async () => {} },
    '@/app/lib/issue-extractor': { extractIssuesFromModules: () => [] },
    '@/app/lib/scan-telemetry-store': { recordScanBatch: async () => {} },
    '@/app/lib/audit-log-store': { recordEventIfConfigured: async () => {} },
    '@/app/lib/usage-ledger': { recordUsageIfConfigured: async () => null, resolveAccountKey: () => null, aiTotalsFromModules: () => ({}), countBlockingFindings: () => 0 },
  }).POST;
});
after(() => {
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const run = (extra, repoUrl = 'https://github.com/acme/app') => post(req({ ...extra, body: { repoUrl, tier: 'quick' } }));

describe('the admin Repo Scan is exempt from payment, and only the admin', () => {
  it('a revocable email admin session on the admin allowlist, same-origin: past the payment gate', async () => {
    calls.length = 0;
    const res = await run({ cookies: emailAdminCookie });
    assert.notEqual(res.status, 402, `charged an admin: ${JSON.stringify(res.body)}`);
    assert.deepEqual(calls, [{ owner: 'acme', repo: 'app' }], 'the scan was started (positive control)');
  });

  it('CONTROL: a bare stateless customer cookie NEVER bypasses payment as admin (hard scope separation)', async () => {
    calls.length = 0;
    const res = await run({ cookies: customerCookie(ADMIN_EMAIL, true) });
    assert.equal(res.status, 402);
    assert.equal(calls.length, 0);
  });

  it('the admin session cookie keeps working', async () => {
    calls.length = 0;
    const res = await run({ cookies: adminCookie });
    assert.notEqual(res.status, 402);
    assert.equal(calls.length, 1);
  });

  it('CONTROL: the same request with no sign-in still answers 402', async () => {
    calls.length = 0;
    const res = await run({});
    assert.equal(res.status, 402);
    assert.match(res.body.error, /Missing sessionId/);
    assert.equal(calls.length, 0);
  });

  it('CONTROL: a signed-in customer who is not on the allowlist still answers 402', async () => {
    const res = await run({ cookies: customerCookie('stranger@example.test', true) });
    assert.equal(res.status, 402);
  });

  it('CONTROL: an allowlisted address the provider did not verify still answers 402', async () => {
    const res = await run({ cookies: customerCookie(ADMIN_EMAIL, false) });
    assert.equal(res.status, 402);
  });

  it('CONTROL: the email admin session cookie from another site (CSRF) is not admin', async () => {
    const res = await run({ cookies: emailAdminCookie, headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' } });
    assert.equal(res.status, 402);
  });
});

describe('the repository URL names a host exactly', () => {
  const ADMIN = () => ({ cookies: emailAdminCookie });
  it('a gluecron.com repository is accepted, the same as a github.com one', async () => {
    calls.length = 0;
    const res = await run(ADMIN(), 'https://gluecron.com/acme/app.git');
    assert.notEqual(res.status, 400);
    assert.deepEqual(calls, [{ owner: 'acme', repo: 'app' }]);
  });
  it('CONTROL: a host that merely contains the name in its path or label is refused', async () => {
    for (const bad of ['https://evil.example/github.com/acme/app', 'https://notgithub.com/acme/app', 'https://github.com.evil.example/acme/app', 'https://evil.example/?u=gluecron.com/acme/app', 'https://github.com/acme']) {
      calls.length = 0;
      const res = await run(ADMIN(), bad);
      assert.equal(res.status, 400, bad);
      assert.equal(calls.length, 0, bad);
    }
  });
});

describe('the tab and the route share one parser', () => {
  const { parseHostedRepoUrl } = require(path.join(LIB, 'repo-url.js'));
  const fs = require('node:fs');
  it('accepts both hosts, exact', () => {
    assert.deepEqual(parseHostedRepoUrl('https://github.com/Acme/app.git'), { host: 'github', owner: 'Acme', repo: 'app' });
    assert.deepEqual(parseHostedRepoUrl(' https://www.gluecron.com/acme/app/tree/main '), { host: 'gluecron', owner: 'acme', repo: 'app' });
    // A scheme is optional (checkout stores the address as typed; repo-url.js withScheme): the same
    // address the paid binding accepts. Everything that is not exactly a hosted repository stays refused.
    assert.deepEqual(parseHostedRepoUrl('github.com/acme/app'), { host: 'github', owner: 'acme', repo: 'app' });
    for (const bad of ['', 'git@github.com:acme/app', 'ftp://github.com/acme/app', 'https://github.com/acme', 'https://github.com/../app', 'https://x.example/github.com/a/b', null]) {
      assert.equal(parseHostedRepoUrl(bad), null, String(bad));
    }
  });
  it('the tab validates with it, not with a substring test', () => {
    const src = fs.readFileSync(path.join(WEB, 'app', 'admin', 'tabs', 'RepoScanTab.tsx'), 'utf8');
    assert.match(src, /parseHostedRepoUrl\(repoUrl\)/);
    assert.doesNotMatch(src, /includes\("github\.com"\)/);
  });
});
