// =============================================================================
// THE ISOLATED SCAN WORKER ON A REAL POSTGRES (ADR-010)
// =============================================================================
// Runs the supervisor's own functions (website/app/lib/scan-worker-process.js,
// scan-worker-db.js) against a throwaway PostgreSQL over a unix socket,
// connecting as the scoped role "gatetest-scan" created by
// infra/postgres/gatetest-scan-role.sql. The role has NO table right: it can only
// call five SECURITY DEFINER functions, each bound to a claim token. Proves:
//   - claim -> child -> validate -> finish through the functions, with the slot
//     shared with the web queue store (a running scan defers the store's claim);
//   - the per-job credential reaches the child on stdin, never the environment, and
//     is deleted once the job is done; the child's environment names no secret;
//   - the role cannot read ANY table, cannot read, delete or use another job's
//     credential, cannot finish or heartbeat a row it does not hold the token for
//     (each with an owner control), and never sees an `api`-host row;
//   - the byte, wall-clock and schema caps each end a job and say why; a result
//     with an unknown key is rejected, never stored;
//   - a supervisor that requires the wall refuses a child that cannot prove it.
// When no PostgreSQL 16+ can be started the suite is SKIPPED with a
// "not checked: <reason>"; GATETEST_REQUIRE_PG=1 turns that into a failure.
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startLocalPg } = require('../helpers/pg-local');
const store = require('../../website/app/lib/scan-queue-store.js');
const lib = require('../../website/app/lib/scan-worker-process.js');
const { dbApi } = require('../../website/app/lib/scan-worker-db.js');
const { createSql, closePools } = require('../../website/app/lib/db-driver.js');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');

const ROOT = path.resolve(__dirname, '..', '..');
const RUNNER = path.join(ROOT, 'tests', 'fixtures', 'scan-worker', 'runner.js');
const CHILD = path.join(ROOT, 'scripts', 'scan-worker.js');
const ROLE_SQL = path.join(ROOT, 'infra', 'postgres', 'gatetest-scan-role.sql');

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# scan-worker-real-postgres: ${skip}\n`);
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); }) : it(name, { skip }, () => {}));

suite('isolated scan worker on a real PostgreSQL', () => {
  const owner = pg.sql;
  let workerSql;
  let api;
  const transport = lib.localTransport(CHILD);
  const open = { isolated: false, egressWall: 'not_checked', detail: 'NOT ISOLATED: test' };
  const ctx = (extra = {}) => ({ api, runnerPath: RUNNER, transport, isolation: open, ...extra });
  const jsonOf = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
  const row = async (id) => {
    const r = (await owner`SELECT status, attempts, last_error, result_json, claim_token FROM scan_queue WHERE id = ${id}`)[0];
    return { ...r, result_json: jsonOf(r.result_json) };
  };
  let n = 0;
  const enqueue = async (repository, host = 'github') => {
    n += 1;
    await store.enqueueScan({ eventId: `ev-${n}`, repository, sha: `sha${n}`, host, sql: owner });
    return (await owner`SELECT id FROM scan_queue WHERE event_id = ${`ev-${n}`}`)[0].id;
  };
  const cred = (id, token, interval = '1 hour') => owner`INSERT INTO scan_job_credentials (job_id, token, expires_at) VALUES (${id}, ${token}, NOW() + ${interval}::interval)`;
  const settle = (id) => owner`UPDATE scan_queue SET status = 'done' WHERE id = ${id}`;

  before(async () => {
    // Migrate-first: the runner builds the schema, then the store seeds the slots.
    assert.equal((await runMigrations(fromUrl(pg.url), path.join(ROOT, 'website', 'migrations', 'schema'))).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
    await store.ensureScanQueueTable(owner, { concurrency: 2 });
    await owner`CREATE TABLE decoy_customers (id INT, email TEXT)`;
    await owner`INSERT INTO decoy_customers VALUES (1, 'a@example.test')`;
    for (let i = 0; i < 2; i += 1) {
      const r = await pg.runScript(fs.readFileSync(ROLE_SQL, 'utf8'));
      assert.equal(r.code, 0, `role SQL failed (run ${i + 1}, it must be idempotent): ${r.err}`);
    }
    workerSql = createSql(pg.urlFor('postgres').replace('//gt@', '//gatetest-scan@'), {}, { GATETEST_DB_POOL_MAX: '2' });
    api = dbApi(workerSql, 1);
  });

  after(async () => {
    await closePools();
    pg.stop();
  });

  it('claims a repository-host row, runs it in a child, validates and completes it', async () => {
    const id = await enqueue('acme/widgets');
    await cred(id, 'tok-readonly');
    const out = await lib.processOneJob(ctx());
    assert.equal(out.state, 'done');
    const r = await row(id);
    assert.equal(r.status, 'done');
    assert.equal(r.claim_token, null, 'the claim token is cleared when the row finishes');
    assert.deepEqual(r.result_json.isolation, open, 'every result carries whether the wall was proven');
    const seen = r.result_json.engineMeta.seen;
    assert.equal(seen.token, 'tok-readonly', 'the child received the job credential on stdin');
    assert.equal(seen.repoUrl, 'https://github.com/acme/widgets');
    assert.equal(seen.tier, 'deterministic');
    assert.equal((await owner`SELECT 1 FROM scan_job_credentials WHERE job_id = ${id}`).length, 0, 'credential deleted with the job');
    assert.equal((await owner`SELECT job_id FROM scan_slots WHERE job_id IS NOT NULL`).length, 0, 'the capacity slot was released');
    assert.ok(!fs.existsSync(seen.workdir), 'the child wiped its working directory');
  });

  it('the child holds no database, secret or token name in its environment', async () => {
    const id = await enqueue('acme/env-check');
    await cred(id, 'tok-env');
    process.env.STRIPE_SECRET_KEY = 'sk_test_should_not_travel';
    process.env.GATETEST_SCAN_DB_URL = 'postgresql://x@localhost/y';
    try { await lib.processOneJob(ctx()); } finally { delete process.env.STRIPE_SECRET_KEY; delete process.env.GATETEST_SCAN_DB_URL; }
    const names = (await row(id)).result_json.engineMeta.seen.envNames;
    assert.deepEqual(names.filter((k) => /STRIPE|DATABASE|DB_URL|TOKEN|SECRET|KEY|PG/.test(k)), []);
    assert.ok(names.includes('GATETEST_NO_TELEMETRY'), 'positive control: the probe really read the child environment');
  });

  it('shares its capacity slot with the web queue store', async () => {
    const a = await enqueue('acme/slot-a');
    const b = await enqueue('acme/slot-b');
    const claimed = await api.claim();
    assert.equal(claimed.state, 'claimed');
    assert.equal(String(claimed.job.id), String(a));
    assert.equal((await store.claimNextJobOutcome(owner, { concurrency: 1 })).deferred, 'concurrency-cap', 'the store sees the slot taken');
    assert.equal((await api.claim()).state, 'deferred');
    assert.equal(await api.finish(claimed.job, 'done', { status: 'complete' }, null), true);
    await settle(a);
    await settle(b);
  });

  it('the role holds no table right: it cannot read, write or delete anything directly', async () => {
    const id = await enqueue('acme/direct');
    for (const q of [
      () => workerSql`SELECT * FROM scan_queue`,
      () => workerSql`SELECT claim_token FROM scan_queue`,
      () => workerSql`SELECT * FROM scan_slots`,
      () => workerSql`SELECT * FROM scan_job_credentials`,
      () => workerSql`DELETE FROM scan_job_credentials`,
      () => workerSql`UPDATE scan_queue SET status = 'done', result_json = '{"forged":true}'::jsonb`,
      () => workerSql`INSERT INTO scan_queue (event_id, repository, sha) VALUES ('x', 'a/b', 'c')`,
      () => workerSql`DELETE FROM scan_queue`,
      () => workerSql`SELECT * FROM decoy_customers`,
      () => workerSql`CREATE TABLE evil (x int)`,
    ]) await assert.rejects(q(), /permission denied/);
    // controls: the owner can read all of it, so "denied" is the role's limit and not a missing table
    assert.ok((await owner`SELECT * FROM scan_queue`).length > 0);
    assert.ok((await owner`SELECT * FROM decoy_customers`).length > 0);
    await settle(id);
  });

  it('a claim token opens one job only: no other job\'s credential, heartbeat or finish', async () => {
    const two = dbApi(workerSql, 2);
    const a = await enqueue('acme/job-a');
    const b = await enqueue('acme/job-b');
    await cred(a, 'secret-of-a');
    await cred(b, 'secret-of-b');
    const ca = (await two.claim()).job;
    const cb = (await two.claim()).job;
    assert.deepEqual([String(ca.id), String(cb.id)], [String(a), String(b)]);
    assert.equal((await two.credential(ca)).token, 'secret-of-a');
    assert.equal((await two.credential(cb)).token, 'secret-of-b');
    const mixed = { id: cb.id, claim_token: ca.claim_token }; // A's token on B's row
    assert.equal(await two.credential(mixed), null, 'cannot read another job\'s credential');
    assert.equal(await two.heartbeat(mixed), false);
    assert.equal(await two.finish(mixed, 'done', { status: 'complete', forged: true }, null), false, 'cannot finish another job\'s row');
    assert.equal(await two.finish({ id: cb.id, claim_token: 'guess' }, 'dead', null, 'x'), false);
    assert.equal(await two.finish({ id: cb.id, claim_token: null }, 'dead', null, 'x'), false);
    assert.equal((await row(b)).status, 'running', 'B is untouched');
    assert.equal((await owner`SELECT token FROM scan_job_credentials WHERE job_id = ${b}`)[0].token, 'secret-of-b', 'B\'s credential survives (control: the owner reads it)');
    assert.equal(await two.finish(cb, 'done', { status: 'complete' }, null), true, 'control: the right token finishes it');
    assert.equal(await two.finish(cb, 'done', { status: 'complete' }, null), false, 'a finished row cannot be finished twice');
    assert.equal(await two.finish(ca, 'dead', null, 'test cleanup'), true);
    await assert.rejects(two.finish(ca, 'bogus', null, null), /unknown outcome/);
  });

  it('the server pins concurrency: a caller asking for 32 still gets at most 2 running scans', async () => {
    await owner`INSERT INTO scan_slots (slot) VALUES (3), (4), (5), (6)`;
    const greedy = dbApi(workerSql, 32);
    const ids = [];
    for (let i = 0; i < 4; i += 1) ids.push(await enqueue(`acme/greedy-${i}`));
    const got = [];
    for (let i = 0; i < 4; i += 1) { const c = await greedy.claim(); if (c.state === 'claimed') got.push(c.job); else assert.equal(c.state, 'deferred'); }
    assert.equal(got.length, 2, 'two claims succeed, the rest are deferred at the server cap');
    assert.equal((await owner`SELECT 1 FROM scan_queue WHERE status = 'running'`).length, 2);
    for (const j of got) assert.equal(await greedy.finish(j, 'done', { status: 'complete' }, null), true);
    for (const id of ids) await settle(id);
    await owner`DELETE FROM scan_slots WHERE slot > 2`;
  });

  it('an api-host row is invisible to the worker (it stays on the inline path)', async () => {
    const id = await enqueue('https://example.test/site', 'api');
    assert.equal((await api.claim()).state, 'idle');
    assert.equal((await row(id)).status, 'queued');
    await settle(id);
  });

  it('an expired credential fails the attempt for a retry instead of scanning', async () => {
    const id = await enqueue('acme/expired');
    await cred(id, 'old', '-1 minute');
    const out = await lib.processOneJob(ctx());
    assert.equal(out.state, 'failed');
    assert.equal(out.retry, true);
    assert.match((await row(id)).last_error, /credential-expired/);
    await settle(id);
  });

  const capCases = [
    ['hang', { wallClockMs: 1500 }, /wall-clock cap/],
    ['flood', { maxResultBytes: 100000 }, /byte cap/],
    ['huge', { maxResultBytes: 1000 }, /byte cap/],
    ['forge', {}, /result rejected: unknown key evil/],
    ['wall', {}, /result rejected: .*unknown key injected/],
  ];
  for (const [name, limits, pattern] of capCases) {
    it(`/${name}: the job ends dead-lettered with the reason, and nothing is stored as a result`, async () => {
      const id = await enqueue(`acme/${name}`);
      const t0 = Date.now();
      const out = await lib.processOneJob(ctx({ limits: { ...lib.DEFAULT_LIMITS, ...limits } }));
      assert.equal(out.state, 'failed');
      assert.equal(out.retry, false);
      assert.match(out.reason, pattern);
      assert.ok(Date.now() - t0 < 15000);
      const r = await row(id);
      assert.equal(r.status, 'dead');
      assert.equal(r.result_json, null);
    });
  }

  it('a crashing child is a retryable failure, not a success', async () => {
    const id = await enqueue('acme/crash');
    const out = await lib.processOneJob(ctx());
    assert.equal(out.state, 'failed');
    assert.equal(out.retry, true);
    assert.notEqual((await row(id)).status, 'done');
    await settle(id);
  });

  it('a supervisor that requires the wall refuses a child that cannot prove it, and the runner never runs', async () => {
    const id = await enqueue('acme/needs-wall');
    const out = await lib.processOneJob(ctx({ isolation: { ...open, isolated: true } }));
    assert.equal(out.state, 'failed');
    assert.equal(out.retry, true);
    assert.match(out.reason, /wall-not-proven/);
    assert.equal((await row(id)).result_json, null);
    await settle(id);
  });
});
