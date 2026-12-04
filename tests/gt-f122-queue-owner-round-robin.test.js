'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('assert/strict');
const path = require('path');
const {
  buildOwnerFairClaimQuery,
  evaluateOwnerCapCompliance,
  planFairDrainOrder,
  extractOwner,
} = require('../src/core/queue-owner-round-robin');
const { startLocalPg } = require('./helpers/pg-local');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');

const MIGRATIONS = path.join(__dirname, '..', 'website', 'migrations', 'schema');

describe('GT-F.122 buildOwnerFairClaimQuery', () => {
  it('builds parameterized CTE query with FOR UPDATE SKIP LOCKED and round-robin ordering', () => {
    const q = buildOwnerFairClaimQuery({ workerId: 'worker-1', perOwnerCap: 3, leaseSeconds: 120 });
    assert.deepEqual(q.params, ['worker-1', 3, 120]);
    assert.match(q.sql, /WITH running_per_owner AS/i);
    assert.match(q.sql, /COALESCE\(r\.running_count, 0\) < \$2::int/);
    assert.match(q.sql, /o\.last_started_at ASC NULLS FIRST/);
    assert.match(q.sql, /q\.created_at ASC/);
    assert.match(q.sql, /FOR UPDATE OF q SKIP LOCKED/);
    assert.match(q.sql, /'worker_id', \$1::text/);
    assert.match(q.sql, /make_interval\(secs => \$3::int\)/);
  });

  it('CONTROL: applies safe defaults for perOwnerCap, leaseSeconds, and tableName', () => {
    const q = buildOwnerFairClaimQuery({ workerId: 'w-default' });
    assert.deepEqual(q.params, ['w-default', 2, 300]);
    assert.match(q.sql, /FROM scan_queue/);
  });

  it('rejects SQL injection tableName, bad workerId, and out-of-range caps/leases', () => {
    for (const badTable of ['scan_queue; DROP TABLE x', 'public.scan_queue', '1bad', '', 'a'.repeat(64)]) {
      assert.throws(() => buildOwnerFairClaimQuery({ workerId: 'w1', tableName: badTable }), /PostgreSQL identifier/);
    }
    for (const badWorker of ['', '   ', 'w\x001', 'w'.repeat(129), null]) {
      assert.throws(() => buildOwnerFairClaimQuery({ workerId: badWorker }), /workerId/);
    }
    for (const badCap of [0, -1, 51, 1.5, '2']) {
      assert.throws(() => buildOwnerFairClaimQuery({ workerId: 'w1', perOwnerCap: badCap }), /perOwnerCap/);
    }
    for (const badLease of [29, 3601, 0, NaN]) {
      assert.throws(() => buildOwnerFairClaimQuery({ workerId: 'w1', leaseSeconds: badLease }), /leaseSeconds/);
    }
  });
});

describe('GT-F.122 evaluateOwnerCapCompliance (three-state control pairs)', () => {
  it('BLOCKED when an owner exceeds perOwnerCap and detects starved waiting tenants', () => {
    const res = evaluateOwnerCapCompliance({
      perOwnerCap: 2,
      activeJobs: [
        { id: 1, repository: 'Acme/a', status: 'running' },
        { id: 2, repository: 'acme/b', status: 'running' },
        { id: 3, repository: 'acme/c', status: 'running' },
      ],
      pendingJobs: [
        { id: 4, repository: 'acme/d', status: 'queued' },
        { id: 5, repository: 'beta/x', status: 'queued' },
        { id: 6, repository: 'beta/y', status: 'queued' },
      ],
    });
    assert.equal(res.status, 'BLOCKED');
    assert.deepEqual(res.overCapOwners, [{ owner: 'acme', activeCount: 3, cap: 2, excess: 1 }]);
    assert.deepEqual(res.starvedOwners, [{ owner: 'beta', activeCount: 0, pendingCount: 2 }]);
    assert.equal(res.eligiblePendingCount, 2);
  });

  it('CONTROL: PASSED when all owners are within perOwnerCap and none are starved', () => {
    const res = evaluateOwnerCapCompliance({
      perOwnerCap: 2,
      activeJobs: [{ id: 1, owner: 'acme' }, { id: 2, owner: 'beta' }],
      pendingJobs: [{ id: 3, owner: 'acme' }, { id: 4, owner: 'beta' }],
    });
    assert.equal(res.status, 'PASSED');
    assert.deepEqual(res.overCapOwners, []);
    assert.deepEqual(res.starvedOwners, []);
    assert.equal(res.eligiblePendingCount, 2);
  });

  it('CONTROL: PASSED at exact cap while flagging waiting owner behind capped owner', () => {
    const res = evaluateOwnerCapCompliance({
      perOwnerCap: 2,
      activeJobs: [{ id: 1, owner: 'acme' }, { id: 2, owner: 'acme' }],
      pendingJobs: [{ id: 3, owner: 'acme' }, { id: 4, owner: 'beta' }],
    });
    assert.equal(res.status, 'PASSED');
    assert.deepEqual(res.overCapOwners, []);
    assert.deepEqual(res.starvedOwners, [{ owner: 'beta', activeCount: 0, pendingCount: 1 }]);
    assert.equal(res.eligiblePendingCount, 1);
  });

  it('NOT CHECKED on missing arrays, invalid cap, or unattributable rows', () => {
    assert.equal(evaluateOwnerCapCompliance(null).status, 'NOT CHECKED');
    assert.equal(evaluateOwnerCapCompliance({ activeJobs: [], pendingJobs: null }).status, 'NOT CHECKED');
    assert.equal(evaluateOwnerCapCompliance({ activeJobs: [], pendingJobs: [], perOwnerCap: 0 }).status, 'NOT CHECKED');
    assert.equal(evaluateOwnerCapCompliance({ activeJobs: [{ id: 1 }], pendingJobs: [] }).status, 'NOT CHECKED');
  });
});

describe('GT-F.122 planFairDrainOrder', () => {
  it('500-job burst from Tenant A never starves Tenant B and stops at perOwnerCap', () => {
    const baseMs = Date.parse('2026-11-01T00:00:00Z');
    const pendingJobs = [];
    for (let i = 0; i < 500; i += 1) {
      pendingJobs.push({ id: i + 1, repository: 'tenant-a/repo', created_at: new Date(baseMs + i * 1000).toISOString() });
    }
    pendingJobs.push({ id: 501, repository: 'tenant-b/repo', created_at: new Date(baseMs + 999999).toISOString() });
    const plan = planFairDrainOrder({ pendingJobs, perOwnerCap: 2, batchSize: 10 });
    assert.deepEqual(plan.claimed.map((j) => extractOwner(j)), ['tenant-a', 'tenant-b', 'tenant-a']);
    assert.equal(plan.claimed[1].id, 501);
    assert.equal(plan.deferredCount, 498);
    assert.deepEqual(plan.activeByOwner, { 'tenant-a': 2, 'tenant-b': 1 });
  });

  it('CONTROL: orders tied idle owners by lastStartedByOwner NULLS FIRST then oldest timestamp', () => {
    const active = { alpha: 0, beta: 0, gamma: 0 };
    const last = { alpha: '2026-11-01T00:05:00Z', beta: '2026-11-01T00:01:00Z', gamma: null };
    const pendingJobs = [
      { id: 1, owner: 'alpha', created_at: '2026-11-01T00:00:01Z' },
      { id: 2, owner: 'beta', created_at: '2026-11-01T00:00:02Z' },
      { id: 3, owner: 'gamma', created_at: '2026-11-01T00:00:03Z' },
    ];
    const plan = planFairDrainOrder({ pendingJobs, activeByOwner: active, lastStartedByOwner: last, perOwnerCap: 1, batchSize: 3 });
    assert.deepEqual(plan.claimed.map((j) => j.owner), ['gamma', 'beta', 'alpha']);
    assert.deepEqual(active, { alpha: 0, beta: 0, gamma: 0 });
  });
});

const pg = startLocalPg();
const pgRequired = process.env.GATETEST_REQUIRE_PG === '1';
const pgSuite = pg.available
  ? describe
  : (name) => describe(name, () => {
    it(`NOT CHECKED when local PostgreSQL is absent (${pg.reason})`, () => {
      if (pgRequired) assert.fail(`GATETEST_REQUIRE_PG=1 but NOT CHECKED: ${pg.reason}`);
      assert.equal(pg.available, false);
      assert.ok(typeof pg.reason === 'string' && pg.reason.length > 0);
    });
  });

pgSuite('GT-F.122 real PostgreSQL differential & burst verification', () => {
  let db;
  before(async () => {
    db = fromUrl(pg.url);
    assert.equal((await runMigrations(db, MIGRATIONS)).status, 'applied');
  });
  after(() => { pg.stop(); });

  const claimOnce = (workerId, perOwnerCap = 2) => {
    const { sql, params } = buildOwnerFairClaimQuery({ workerId, perOwnerCap, leaseSeconds: 300 });
    return db.query(sql, params);
  };

  it('50 Tenant A rows + 1 Tenant B row: B is claimed second and A is capped at 2', async () => {
    await pg.sql`DELETE FROM scan_queue`;
    const seeded = [];
    for (let i = 1; i <= 50; i += 1) {
      const sha = String(i).padStart(40, '0');
      const rows = await pg.sql`INSERT INTO scan_queue (event_id, repository, sha, status, created_at, next_run_at)
        VALUES (${`a-${i}`}, 'acme/app', ${sha}, 'queued', NOW() - make_interval(secs => ${1000 - i}), NOW() - interval '1 minute')
        RETURNING id, repository, created_at`;
      seeded.push(rows[0]);
    }
    const bRows = await pg.sql`INSERT INTO scan_queue (event_id, repository, sha, status, created_at, next_run_at)
      VALUES ('b-1', 'beta/app', ${'9'.repeat(40)}, 'queued', NOW(), NOW() - interval '1 minute')
      RETURNING id, repository, created_at`;
    seeded.push(bRows[0]);
    const c1 = await claimOnce('w1', 2);
    const c2 = await claimOnce('w2', 2);
    const c3 = await claimOnce('w3', 2);
    const c4 = await claimOnce('w4', 2);
    assert.equal(c1[0].owner, 'acme');
    assert.equal(c2[0].owner, 'beta');
    assert.equal(c3[0].owner, 'acme');
    assert.equal(c4.length, 0);
    assert.equal(c2[0].metadata.worker_id, 'w2');
    const expected = planFairDrainOrder({ pendingJobs: seeded, perOwnerCap: 2, batchSize: 4 });
    assert.deepEqual([c1[0].id, c2[0].id, c3[0].id].map(Number), expected.claimed.map((j) => Number(j.id)));
  });

  it('CONTROL: idle owner with NULL last_started_at beats recently-completed owner', async () => {
    await pg.sql`DELETE FROM scan_queue`;
    await pg.sql`INSERT INTO scan_queue (event_id, repository, sha, status, created_at, started_at, next_run_at)
      VALUES ('done-a', 'acme/app', ${'1'.repeat(40)}, 'done', NOW() - interval '5 minutes', NOW() - interval '1 minute', NOW() - interval '5 minutes')`;
    await pg.sql`INSERT INTO scan_queue (event_id, repository, sha, status, created_at, next_run_at)
      VALUES ('q-a', 'acme/app', ${'2'.repeat(40)}, 'queued', NOW() - interval '4 minutes', NOW() - interval '1 minute')`;
    await pg.sql`INSERT INTO scan_queue (event_id, repository, sha, status, created_at, next_run_at)
      VALUES ('q-b', 'gamma/app', ${'3'.repeat(40)}, 'queued', NOW() - interval '10 seconds', NOW() - interval '1 minute')`;
    const first = await claimOnce('w-idle', 1);
    assert.equal(first[0].owner, 'gamma');
  });
});
