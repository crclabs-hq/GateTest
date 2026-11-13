// =============================================================================
// ZERO-TRUST TENANT SCOPING ON A REAL POSTGRES
// =============================================================================
// Every pair is: the tenant's own row is allowed, another tenant's is refused.
//   - installation store: a stored customer link is never replaced (first claim)
//   - customerOwnsRepo: scans.customer_email / linked installation prove a repo
//   - requireRepoTenant + the Sentry connect/callback routes, real handlers:
//     own repo proceeds, someone else's repo is 403, signed out 401,
//     unverified e-mail 403, unreadable store 503 (never a pass)
// When no PostgreSQL 16+ is installed the suite says NOT CHECKED;
// GATETEST_REQUIRE_PG=1 (the merge gate) turns that into a failure.
// =============================================================================
'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..');
const LIB = path.join(ROOT, 'website', 'app', 'lib');
const { startLocalPg } = require('../helpers/pg-local');
const { loadTsRoute } = require('../helpers/load-ts-route');
const { runMigrations } = require(path.join(LIB, 'migrate', 'runner.js'));
const { fromUrl } = require(path.join(LIB, 'migrate', 'adapter.js'));
const gate = require(path.join(LIB, 'migrate', 'require-schema.js'));
const { persistInstallation } = require(path.join(LIB, 'installation-store.js'));
const { customerOwnsRepo } = require(path.join(LIB, 'repo-ownership.js'));

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# zero-trust-tenant-scope-pg: ${skip}\n`);
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

class FakeResponse {
  constructor(body, status, headers = {}) { this.body = body; this.status = status; this.headers = headers; this.set = []; this.cookies = { set: (...a) => this.set.push(a) }; }
  static json(body, init = {}) { return new FakeResponse(body, init.status || 200, init.headers); }
  static redirect(url) { return new FakeResponse(null, 307, { location: String(url) }); }
}

suite('tenant scoping on a real PostgreSQL', () => {
  const { sql } = pg;
  after(() => { gate.useAdapterForTests(null); pg.stop(); });
  const ALICE = 'alice@example.com';
  const BOB = 'bob@example.com';

  it('setup', async () => {
    // The tables come from the migration runner (ADR-003), not from the stores.
    const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
    assert.equal((await runMigrations(adapter, path.join(ROOT, 'website', 'migrations', 'schema'))).status, 'applied');
    gate.useAdapterForTests(adapter);
    await sql`INSERT INTO scans (id, session_id, customer_email, repo_url, tier) VALUES ('1', 'cs_1', ${ALICE}, 'https://github.com/Alice/Widgets.git', 'quick')`;
    await sql`INSERT INTO scans (id, session_id, customer_email, repo_url, tier) VALUES ('2', 'cs_2', ${BOB}, 'https://github.com/bob/secret-repo/', 'quick')`;
  });

  it('installation store: a stored customer link is never replaced by a later claimant', async () => {
    await persistInstallation({ installationId: '900', customerEmail: ALICE, customerLogin: 'alice', accountLogin: 'alice', sql });
    await persistInstallation({ installationId: '900', customerEmail: BOB, customerLogin: 'bob', setupAction: 'update', sql });
    const [row] = await sql`SELECT customer_email, customer_login, setup_action FROM installations WHERE installation_id = '900'`;
    assert.equal(row.customer_email, ALICE);
    assert.equal(row.customer_login, 'alice');
  });

  it('control: an unlinked installation takes its first claimant, and an anonymous re-install keeps the link', async () => {
    await persistInstallation({ installationId: '901', accountLogin: 'carol', sql });
    await persistInstallation({ installationId: '901', customerEmail: ALICE, sql });
    await persistInstallation({ installationId: '901', sql });
    const [row] = await sql`SELECT customer_email FROM installations WHERE installation_id = '901'`;
    assert.equal(row.customer_email, ALICE);
  });

  const hostSays = (perm, status = 200) => async () => ({ status, data: { permissions: perm } });

  it('customerOwnsRepo: a paid scan alone is NOT ownership (buyer of a victim repo scan)', async () => {
    await sql`INSERT INTO scans (id, session_id, customer_email, repo_url, tier) VALUES ('3', 'cs_3', ${BOB}, 'https://github.com/victim/public-repo', 'quick')`;
    const r = await customerOwnsRepo({ sql, email: BOB, repoUrl: 'https://github.com/victim/public-repo', userToken: 't', githubApi: hostSays({ admin: false, push: false }) });
    assert.equal(r.state, 'not_owned');
    assert.equal(r.paidScan, true);
    const noToken = await customerOwnsRepo({ sql, email: BOB, repoUrl: 'https://github.com/victim/public-repo' });
    assert.equal(noToken.state, 'not_checked');
  });

  it('customerOwnsRepo: host-proven admin or push is owned (any URL spelling); pull-only and 404 are not', async () => {
    for (const url of ['https://github.com/alice/widgets', 'https://GitHub.com/Alice/Widgets/', 'https://github.com/alice/widgets.git']) {
      assert.equal((await customerOwnsRepo({ sql, email: BOB, repoUrl: url, userToken: 't', githubApi: hostSays({ push: true }) })).state, 'owned', url);
    }
    assert.equal((await customerOwnsRepo({ sql, email: BOB, repoUrl: 'https://github.com/x/y', userToken: 't', githubApi: hostSays({ admin: true }) })).state, 'owned');
    assert.equal((await customerOwnsRepo({ sql, email: BOB, repoUrl: 'https://github.com/x/y', userToken: 't', githubApi: hostSays({ pull: true }) })).state, 'not_owned');
    assert.equal((await customerOwnsRepo({ sql, email: BOB, repoUrl: 'https://github.com/x/y', userToken: 't', githubApi: hostSays(null, 404) })).state, 'not_owned');
  });

  it('customerOwnsRepo: host unreachable, erroring, or another host is not_checked, never owned', async () => {
    const down = async () => { throw new Error('net'); };
    assert.equal((await customerOwnsRepo({ sql, email: BOB, repoUrl: 'https://github.com/x/y', userToken: 't', githubApi: down })).state, 'not_checked');
    assert.equal((await customerOwnsRepo({ sql, email: BOB, repoUrl: 'https://github.com/x/y', userToken: 't', githubApi: hostSays({ push: true }, 502) })).state, 'not_checked');
    assert.equal((await customerOwnsRepo({ sql, email: BOB, repoUrl: 'https://gluecron.com/x/y', userToken: 't', githubApi: hostSays({ push: true }) })).state, 'not_checked');
  });

  it('customerOwnsRepo: an installation linked to the customer proves its account owner, nobody else', async () => {
    assert.equal((await customerOwnsRepo({ sql, email: ALICE, repoUrl: 'https://github.com/alice/never-scanned' })).state, 'owned');
    assert.equal((await customerOwnsRepo({ sql, email: BOB, repoUrl: 'https://github.com/alice/never-scanned' })).state, 'not_checked');
    assert.equal((await customerOwnsRepo({ sql, email: BOB, repoUrl: 'https://github.com/alice/never-scanned', userToken: 't', githubApi: hostSays({ pull: true }) })).state, 'not_owned');
  });

  it('customerOwnsRepo: an unreadable store is not_checked, never owned', async () => {
    const broken = async () => { throw new Error('db down'); };
    assert.deepEqual(await customerOwnsRepo({ sql: broken, email: ALICE, repoUrl: 'https://github.com/alice/widgets' }), { state: 'not_checked' });
  });

  // ── the real route handlers ────────────────────────────────────────────────
  const sessions = {
    alice: { e: ALICE, u: 'alice', ev: true, a: 'tok-alice' },
    bobUnverified: { e: BOB, u: 'bob', a: 'tok-bob' },
    bob: { e: BOB, u: 'bob', ev: true, a: 'tok-bob' },
  };
  // GitHub as the route's user token sees it: alice pushes to her repos only.
  let hostDown = false;
  const fakeGithub = async (_m, p, token) => {
    if (hostDown) throw new Error('github unreachable');
    const mine = token === 'tok-alice' && /^\/repos\/alice\//.test(p);
    return { status: 200, data: { permissions: { admin: false, push: mine } } };
  };
  function loadSentry(which, who, dbSql = sql) {
    process.env.SESSION_SECRET = 'test-secret';
    const tenant = loadTsRoute('app/lib/repo-tenant-http.ts', {
      'next/server': { NextResponse: FakeResponse },
      'next/headers': { cookies: async () => ({ get: () => (who ? { value: who } : undefined) }) },
      './db': { getDb: () => dbSql },
      './github-app': { githubApi: (...a) => fakeGithub(...a) },
      './customer-session': { CUSTOMER_COOKIE_NAME: 'c', verifyCustomerSession: (t) => (t ? sessions[t] || null : null) },
    });
    return loadTsRoute(`app/api/integrations/sentry/${which}/route.ts`, {
      'next/server': { NextResponse: FakeResponse },
      '@/app/lib/site-url': { SITE_URL: 'https://site.test' },
      '@/app/lib/repo-tenant-http': tenant,
      '@/app/lib/db': { getDb: () => dbSql },
      '@/app/lib/sentry-client.js': { exchangeOAuthCode: async () => ({ accessToken: 'at', refreshToken: null, expiresAt: null, scope: null, orgId: 'org' }) },
      '@/app/lib/external-integrations-store.js': { VENDORS: { SENTRY: 'sentry' }, ensureExternalIntegrationsTable: async () => {}, connectIntegration: async (o) => { loadSentry.connected.push(o.repoUrl); return { id: 1 }; } },
    });
  }
  loadSentry.connected = [];
  const connectReq = (repo) => ({ url: `https://site.test/api/integrations/sentry/connect?repoUrl=${encodeURIComponent(repo)}` });

  it('sentry connect: the repo owner proceeds to the vendor; a stranger is 403; signed out 401; unverified e-mail 403', async () => {
    process.env.SENTRY_CLIENT_ID = 'cid';
    const own = await loadSentry('connect', 'alice').GET(connectReq('https://github.com/alice/widgets'));
    assert.equal(own.status, 307);
    assert.match(own.headers.location, /^https:\/\/sentry\.io\/oauth\/authorize/);
    const other = await loadSentry('connect', 'alice').GET(connectReq('https://github.com/bob/secret-repo'));
    assert.equal(other.status, 403);
    assert.equal((await loadSentry('connect', null).GET(connectReq('https://github.com/alice/widgets'))).status, 401);
    assert.equal((await loadSentry('connect', 'bobUnverified').GET(connectReq('https://github.com/bob/secret-repo/'))).status, 403);
    const down = await loadSentry('connect', 'alice', async () => { throw new Error('down'); }).GET(connectReq('https://github.com/alice/widgets'));
    assert.equal(down.status, 503);
    hostDown = true;
    const hostUnreachable = await loadSentry('connect', 'bob').GET(connectReq('https://github.com/victim/public-repo'));
    hostDown = false;
    assert.equal(hostUnreachable.status, 503, 'host unreachable is not-checked, never owned');
    const buyer = await loadSentry('connect', 'bob').GET(connectReq('https://github.com/victim/public-repo'));
    assert.equal(buyer.status, 403, 'a paid-scan buyer who does not own the repo is refused');
  });

  it('sentry callback: credentials bind only to a repo the signed-in customer owns', async () => {
    process.env.SENTRY_CLIENT_ID = 'cid';
    process.env.SENTRY_CLIENT_SECRET = 'cs';
    const stateFor = (repo) => `abc:${Buffer.from(repo).toString('base64url')}`;
    const call = (who, repo) => {
      const state = stateFor(repo);
      return loadSentry('callback', who).GET({
        url: `https://site.test/api/integrations/sentry/callback?code=c&state=${encodeURIComponent(state)}`,
        cookies: { get: () => ({ value: state }) },
      });
    };
    loadSentry.connected.length = 0;
    const own = await call('alice', 'https://github.com/alice/widgets');
    assert.equal(own.status, 307);
    assert.deepEqual(loadSentry.connected, ['https://github.com/alice/widgets']);
    loadSentry.connected.length = 0;
    const stolen = await call('alice', 'https://github.com/bob/secret-repo');
    assert.equal(stolen.status, 403);
    assert.equal((await call(null, 'https://github.com/alice/widgets')).status, 401);
    assert.deepEqual(loadSentry.connected, [], "nothing was bound to someone else's repo");
  });
});
