// =============================================================================
// THE ISOLATED SCAN WORKER ON A REAL POSTGRES (ADR-010)
// =============================================================================
// Runs the worker's own functions (website/app/lib/scan-worker-process.js)
// against a throwaway PostgreSQL over a unix socket, connecting as the scoped
// role "gatetest-scan" created by infra/postgres/gatetest-scan-role.sql. Proves:
//   - the worker claims a queued repository-host row, runs it in a child process
//     and completes it through the ordinary queue store (claim token, slot);
//   - the per-job credential reaches the child through a file, not the
//     environment, and is deleted once the job is done;
//   - the working directory is wiped; the child sees no database or secret name;
//   - the role cannot read a finished row's findings, other tables, `api`-host rows,
//     insert, delete or rewrite which repository a row names (control: the
//     owner can do each of those);
//   - the wall-clock, output and result-size caps each end a job and say why.
// When no PostgreSQL 16+ can be started the suite is SKIPPED with a
// "not checked: <reason>"; GATETEST_REQUIRE_PG=1 turns that into a failure.
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startLocalPg } = require('../helpers/pg-local');
const store = require('../../website/app/lib/scan-queue-store.js');
const lib = require('../../website/app/lib/scan-worker-process.js');
const { createSql, closePools } = require('../../website/app/lib/db-driver.js');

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
  let workRoot;
  const iso = { isolated: false, egressWall: 'not_checked', detail: 'NOT ISOLATED: test' };
  const ctx = () => ({ sql: workerSql, queueStore: store, runnerPath: RUNNER, childEntry: CHILD, workRoot, isolation: iso });
  // pg-local returns jsonb as text (psql CSV); the real driver parses it.
  const row = async (id) => {
    const r = (await owner`SELECT status, attempts, last_error, result_json FROM scan_queue WHERE id = ${id}`)[0];
    return { ...r, result_json: typeof r.result_json === 'string' ? JSON.parse(r.result_json) : r.result_json };
  };
  let n = 0;
  const enqueue = async (repository, host = 'github') => {
    n += 1;
    await store.enqueueScan({ eventId: `ev-${n}`, repository, sha: `sha${n}`, host, sql: owner });
    return (await owner`SELECT id FROM scan_queue WHERE event_id = ${`ev-${n}`}`)[0].id;
  };

  before(async () => {
    await store.ensureScanQueueTable(owner, { concurrency: 1 });
    await owner`CREATE TABLE decoy_customers (id INT, email TEXT)`;
    await owner`INSERT INTO decoy_customers VALUES (1, 'a@example.test')`;
    const r = await pg.runScript(fs.readFileSync(ROLE_SQL, 'utf8'));
    assert.equal(r.code, 0, `role SQL failed: ${r.err}`);
    const r2 = await pg.runScript(fs.readFileSync(ROLE_SQL, 'utf8'));
    assert.equal(r2.code, 0, `role SQL is not idempotent: ${r2.err}`);
    workerSql = createSql(pg.urlFor('postgres').replace('//gt@', '//gatetest-scan@'), {}, { GATETEST_DB_POOL_MAX: '2' });
    workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-scanwork-'));
    process.env.GATETEST_SCAN_CONCURRENCY = '1';
  });

  after(async () => {
    await closePools();
    fs.rmSync(workRoot, { recursive: true, force: true });
    pg.stop();
  });

  it('claims a repository-host row, runs it in a child and completes it', async () => {
    const id = await enqueue('acme/widgets');
    await owner`INSERT INTO scan_job_credentials (job_id, token, expires_at) VALUES (${id}, 'tok-readonly', NOW() + interval '1 hour')`;
    const out = await lib.processOneJob(ctx());
    assert.equal(out.state, 'done');
    assert.equal(String(out.jobId), String(id));
    assert.equal(out.credentialCleanup, 'deleted');
    const r = await row(id);
    assert.equal(r.status, 'done');
    assert.equal(r.result_json.status, 'complete');
    assert.deepEqual(r.result_json.isolation, iso, 'every result carries whether the wall was proven');
    assert.equal(r.result_json.seen.token, 'tok-readonly', 'the child received the job credential');
    assert.equal(r.result_json.seen.repoUrl, 'https://github.com/acme/widgets');
    assert.equal(r.result_json.seen.tier, 'deterministic');
    assert.equal((await owner`SELECT 1 FROM scan_job_credentials WHERE job_id = ${id}`).length, 0, 'credential deleted after the job');
    const slots = await owner`SELECT job_id FROM scan_slots WHERE job_id IS NOT NULL`;
    assert.equal(slots.length, 0, 'the capacity slot was released');
    assert.deepEqual(fs.readdirSync(workRoot), [], 'the working directory is wiped');
  });

  it('the child holds no database, secret or token name in its environment', async () => {
    const id = await enqueue('acme/env-check');
    await owner`INSERT INTO scan_job_credentials (job_id, token, expires_at) VALUES (${id}, 'tok-env', NOW() + interval '1 hour')`;
    process.env.STRIPE_SECRET_KEY = 'sk_test_should_not_travel';
    process.env.GATETEST_SCAN_DB_URL = 'postgresql://x@localhost/y';
    try { await lib.processOneJob(ctx()); } finally { delete process.env.STRIPE_SECRET_KEY; delete process.env.GATETEST_SCAN_DB_URL; }
    const names = (await row(id)).result_json.seen.envNames;
    assert.deepEqual(names.filter((k) => /STRIPE|DATABASE|DB_URL|TOKEN|SECRET|KEY|PG/.test(k)), []);
    assert.ok(names.includes('GATETEST_SCAN_CHILD'), 'positive control: the probe really read the child environment');
  });

  it('the role cannot read finished results or other tables, and cannot insert, delete or retarget a row', async () => {
    const done = await enqueue('acme/finished');
    await lib.processOneJob(ctx());
    assert.equal((await row(done)).status, 'done');
    // control: the owner reads the result; the role does not
    assert.ok((await owner`SELECT result_json FROM scan_queue WHERE id = ${done}`)[0].result_json);
    await assert.rejects(workerSql`SELECT result_json FROM scan_queue WHERE id = ${done}`, /permission denied/);
    await assert.rejects(workerSql`SELECT last_error FROM scan_queue WHERE id = ${done}`, /permission denied/);
    assert.equal((await workerSql`SELECT status FROM scan_queue WHERE id = ${done}`)[0].status, 'done', 'it can still see that a row finished');
    await assert.rejects(workerSql`UPDATE scan_queue SET status = 'queued' WHERE id = ${done}`.then((r) => { if (!r.length) throw new Error('permission denied (0 rows: the policy hides a finished row from UPDATE)'); }), /permission denied/);
    await assert.rejects(workerSql`SELECT * FROM decoy_customers`, /permission denied/);
    await assert.rejects(workerSql`INSERT INTO scan_queue (event_id, repository, sha) VALUES ('x', 'a/b', 'c')`, /permission denied/);
    await assert.rejects(workerSql`DELETE FROM scan_queue`, /permission denied/);
    await assert.rejects(workerSql`UPDATE scan_queue SET repository = 'evil/repo'`, /permission denied/);
    await assert.rejects(workerSql`CREATE TABLE evil (x int)`, /permission denied/);
    // control: the owner could have done the insert
    await owner`INSERT INTO decoy_customers VALUES (2, 'b@example.test')`;
  });

  it('an api-host row is invisible to the worker (it stays on the inline path)', async () => {
    const id = await enqueue('https://example.test/site', 'api');
    assert.deepEqual(await lib.processOneJob(ctx()), { state: 'idle' });
    assert.equal((await row(id)).status, 'queued');
    assert.ok((await owner`SELECT id FROM scan_queue WHERE id = ${id}`).length === 1, 'control: the owner sees it');
    await owner`UPDATE scan_queue SET status = 'done' WHERE id = ${id}`;
  });

  it('an expired credential fails the attempt for a retry instead of scanning', async () => {
    const id = await enqueue('acme/expired');
    await owner`INSERT INTO scan_job_credentials (job_id, token, expires_at) VALUES (${id}, 'old', NOW() - interval '1 minute')`;
    const out = await lib.processOneJob(ctx());
    assert.equal(out.state, 'failed');
    assert.equal(out.retry, true);
    assert.match((await row(id)).last_error, /credential-expired/);
    await owner`UPDATE scan_queue SET status = 'done' WHERE id = ${id}`;
  });

  const capCases = [
    ['/hang', { wallClockMs: 1500 }, /wall-clock cap/],
    ['/flood', { maxOutputBytes: 100000 }, /bytes of output/],
    ['/huge', { maxResultBytes: 1000 }, /over the 1000 cap/],
  ];
  for (const [name, limits, pattern] of capCases) {
    it(`the ${name.slice(1)} cap ends the job, dead-letters it and wipes the workdir`, async () => {
      const id = await enqueue(`acme${name}`);
      const t0 = Date.now();
      const out = await lib.processOneJob({ ...ctx(), limits: { ...lib.DEFAULT_LIMITS, ...limits } });
      assert.equal(out.state, 'failed');
      assert.equal(out.retry, false);
      assert.match(out.reason, pattern);
      assert.ok(Date.now() - t0 < 15000);
      const r = await row(id);
      assert.equal(r.status, 'dead');
      assert.match(r.last_error, pattern);
      assert.deepEqual(fs.readdirSync(workRoot), []);
    });
  }

  it('a crashing child is a retryable failure, not a success', async () => {
    const id = await enqueue('acme/crash');
    const out = await lib.processOneJob(ctx());
    assert.equal(out.state, 'failed');
    assert.equal(out.retry, true);
    assert.notEqual((await row(id)).status, 'done');
    await owner`UPDATE scan_queue SET status = 'done' WHERE id = ${id}`;
  });
});
