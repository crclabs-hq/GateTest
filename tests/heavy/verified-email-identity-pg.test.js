// =============================================================================
// A SESSION WHOSE E-MAIL IS NOT VERIFIED IS NOT THAT E-MAIL'S ACCOUNT - on a
// real PostgreSQL. A's scans are seeded; the real dashboard read and the real
// claim writers run for the three kinds of session:
//   verified A      : reads A's scans, writes A's row
//   unverified A    : a session whose `e` is A's address but `ev` is not true
//                     (ev false, and a legacy payload with no ev): 403, no rows
//                     read, ZERO rows written
//   verified B      : sees none of A's scans, writes a row for B only
// When no PostgreSQL 16+ is installed the suite says NOT CHECKED;
// GATETEST_REQUIRE_PG=1 (the merge gate) turns that into a failure.
// =============================================================================
'use strict';

const { describe, it, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..');
const LIB = path.join(ROOT, 'website', 'app', 'lib');
const { startLocalPg } = require('../helpers/pg-local');
const h = require('../helpers/verified-session-harness');
const { runMigrations } = require(path.join(LIB, 'migrate', 'runner.js'));
const { fromUrl } = require(path.join(LIB, 'migrate', 'adapter.js'));
const gate = require(path.join(LIB, 'migrate', 'require-schema.js'));
const claimLib = require(path.join(LIB, 'scan-claim.js'));

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# verified-email-identity-pg: ${skip}\n`);
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

const { SECRET, ALICE, BOB, loadTsRoute } = h;
const SCAN = 'scn_0123456789abcdef01';
const KINDS = ['unverified', 'legacy'];

suite('verified-email identity on a real PostgreSQL', () => {
  const { sql } = pg;
  const saved = {};
  beforeEach(() => {
    for (const [k, v] of Object.entries({ SESSION_SECRET: SECRET, GITHUB_CLIENT_ID: 'i', GITHUB_CLIENT_SECRET: 's', NEXT_PUBLIC_BASE_URL: 'https://site.test' })) { saved[k] = process.env[k]; process.env[k] = v; }
  });
  afterEach(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  after(() => { gate.useAdapterForTests(null); pg.stop(); });

  const count = async (email) => Number((await sql`SELECT COUNT(*)::int AS n FROM scans WHERE LOWER(customer_email) = ${email}`)[0].n);

  function harness(kind, email) {
    const cs = h.customerSession();
    const jar = h.jar(kind ? { gatetest_customer: h.mint(cs, kind, email) } : {});
    const { mocks } = h.sessionMocks(cs, jar);
    return { cs, jar, mocks };
  }
  function dashboard(kind, email) {
    const { mocks } = harness(kind, email);
    return loadTsRoute('app/api/dashboard/route.ts', {
      ...mocks,
      '@/app/lib/password-auth-http': { csrfOk: () => true },
      '../../lib/db': { getDb: () => sql },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
    }).POST(h.request({}));
  }
  function claimRoute(kind, email) {
    const { mocks } = harness(kind, email);
    const claimServer = loadTsRoute('app/lib/scan-claim-server.ts', { './db': { getDb: () => sql } });
    return loadTsRoute('app/api/scans/claim/route.ts', {
      ...mocks,
      '@/app/lib/adoption-track': { trackFunnel: async () => {} },
      '@/app/lib/password-auth-http': { csrfOk: () => true, sessionSecret: () => SECRET },
      '@/app/lib/scan-claim-server': claimServer,
      '@/app/lib/share-token': { verifyShare: () => ({ result: { scanId: SCAN, repo_url: 'https://github.com/x/y', scannedAt: new Date().toISOString(), healthScore: 80, gradeSummary: 'ok' } }) },
    });
  }

  it('setup: the migration runner builds the schema; A has two scans and a customer row', async () => {
    const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
    assert.equal((await runMigrations(adapter, path.join(ROOT, 'website', 'migrations', 'schema'))).status, 'applied');
    gate.useAdapterForTests(adapter);
    await sql`INSERT INTO scans (id, session_id, customer_email, repo_url, tier) VALUES ('a1', 'cs_a1', ${ALICE}, 'https://github.com/alice/one', 'full')`;
    await sql`INSERT INTO scans (id, session_id, customer_email, repo_url, tier) VALUES ('a2', 'cs_a2', ${ALICE}, 'https://github.com/alice/two', 'quick')`;
    await sql`INSERT INTO customers (id, email, github_login) VALUES ('c-a', ${ALICE}, 'alice')`;
    assert.equal(await count(ALICE), 2);
    assert.equal(await count(BOB), 0);
  });

  it('dashboard read: verified A sees A\'s two scans and customer row', async () => {
    const res = await dashboard('verified', ALICE);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.scans.map((s) => s.id).sort(), ['a1', 'a2']);
    assert.equal(res.body.customer.email, ALICE);
  });

  it('dashboard read: a session with e = A that is not verified (ev false / no ev) gets 403 and none of A\'s rows', async () => {
    for (const kind of KINDS) {
      const res = await dashboard(kind, ALICE);
      assert.equal(res.status, 403, kind);
      assert.equal(res.body.code, 'email_not_verified');
      assert.equal(res.body.scans, undefined, `${kind}: no scans in the body`);
      assert.equal(res.body.customer, undefined);
    }
  });

  it('dashboard read: verified B sees none of A\'s scans', async () => {
    const res = await dashboard('verified', BOB);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.scans, []);
    assert.equal(res.body.customer, null);
  });

  it('claim write: an unverified session with e = A changes ZERO rows (403), for both unverified kinds', async () => {
    const before = await count(ALICE);
    for (const kind of KINDS) {
      const res = await claimRoute(kind, ALICE).POST(h.request({ body: { t: 'x' } }));
      assert.equal(res.status, 403, kind);
      assert.equal(res.body.state, 'email_not_verified');
    }
    assert.equal(await count(ALICE), before, 'no row was written into A\'s dashboard');
    assert.equal(Number((await sql`SELECT COUNT(*)::int AS n FROM scans WHERE session_id = ${`claim_${SCAN}`}`)[0].n), 0, 'no claim row anywhere');
  });

  it('claim write: verified B writes a row for B, none for A; verified A writes A\'s row; the same scan saved twice is one row each', async () => {
    const aBefore = await count(ALICE);
    assert.equal((await claimRoute('verified', BOB).POST(h.request({ body: { t: 'x' } }))).body.state, 'saved');
    assert.equal(await count(BOB), 1);
    assert.equal(await count(ALICE), aBefore, 'B\'s save did not touch A');
    assert.equal((await claimRoute('verified', ALICE).POST(h.request({ body: { t: 'x' } }))).body.state, 'saved');
    assert.equal(await claimRoute('verified', ALICE).POST(h.request({ body: { t: 'x' } })).then((r) => r.body.state), 'saved');
    assert.equal(await count(ALICE), aBefore + 1);
  });

  it('claim read: A sees saved, unverified e = A is 403, B sees saved only for B\'s own row', async () => {
    const get = (kind, email) => claimRoute(kind, email).GET(h.request({ url: `https://site.test/api/scans/claim?id=${SCAN}` }));
    assert.equal((await get('verified', ALICE)).body.state, 'saved');
    for (const kind of KINDS) assert.equal((await get(kind, ALICE)).status, 403, kind);
    assert.equal((await get('verified', BOB)).body.state, 'saved');
    assert.equal((await get('verified', 'carol@example.com')).body.state, 'not_saved');
  });

  it('sign-in writer: saveClaimOnSignIn writes for a verified address and writes nothing for an unverified one', async () => {
    const server = loadTsRoute('app/lib/scan-claim-server.ts', { './db': { getDb: () => sql } });
    const cookie = claimLib.signClaim({ kind: 'claim', scanId: 'scn_ffffffffffffffffff', repoUrl: 'https://github.com/x/z', scannedAt: new Date().toISOString(), modulesRun: [], score: 1, summary: 's' }, SECRET);
    const before = await count(ALICE);
    assert.equal(await server.saveClaimOnSignIn(cookie, ALICE, false, SECRET), 'unverified');
    assert.equal(await count(ALICE), before);
    assert.equal(await server.saveClaimOnSignIn(cookie, ALICE, true, SECRET), 'saved');
    assert.equal(await count(ALICE), before + 1);
  });
});
