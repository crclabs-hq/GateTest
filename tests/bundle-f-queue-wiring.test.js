'use strict';

/**
 * Bundle F-Queue end-to-end wiring & real PostgreSQL 16 verification:
 *   1. GT-F.121 — live pg_stat_user_tables / pg_stat_activity vacuum health + /api/platform-status
 *   2. GT-S.22  — per-tenant daily quota admission + burst fairness round-robin
 *   3. GT-S.23  — partition maintenance ops CLI + concurrent shard-scoped SKIP LOCKED claiming
 *   4. KI 129   — scan_queue_paused kill switch (DB + env + worker + audited console action) -> GT-S.5
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { startLocalPg } = require('./helpers/pg-local');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { loadControl, KEY } = require('./control-harness');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');

const store = require('../website/app/lib/scan-queue-store');
const queueHealth = require('../website/app/lib/scan-queue-health');
const queueFairness = require('../website/app/lib/scan-queue-fairness');
const queuePause = require('../website/app/lib/scan-queue-pause');
const { runWorkerTick } = require('../website/app/lib/scan-worker');

const ROOT = path.resolve(__dirname, '..');
const MIGRATIONS = path.join(ROOT, 'website', 'migrations', 'schema');
const PARTITION_CLI = path.join(ROOT, 'scripts', 'ops', 'scan-queue-partition-plan.js');

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
const required = process.env.GATETEST_REQUIRE_PG === '1';
const pgSuite = !skip
  ? describe
  : (name) => (required ? it(name, () => assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`)) : it(name, { skip }, () => {}));

describe('GT-S.23 scripts/ops/scan-queue-partition-plan.js CLI controls', () => {
  const runCli = (args) => spawnSync(process.execPath, [PARTITION_CLI, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });

  it('positive control: generates monthly partitions across year boundary, retention drops, and shard routing (exit 0)', () => {
    const existing = JSON.stringify([
      { tableName: 'scan_queue', partitionName: 'scan_queue_2026_07', from: '2026-07-01T00:00:00.000Z', to: '2026-08-01T00:00:00.000Z' },
      { tableName: 'scan_queue', partitionName: 'scan_queue_2026_12', from: '2026-12-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z' },
    ]);
    const res = runCli([
      '--start', '2026-12-01', '--months', '3', '--retain-days', '90',
      '--now', '2026-12-07T00:00:00Z', '--existing-json', existing,
      '--shard-owner', 'Acme/Web-App', '--shards', '16', '--json',
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const plan = JSON.parse(res.stdout);
    assert.equal(plan.status, 'ok');
    assert.deepEqual(
      plan.partitionPlans.map((p) => p.partitionName),
      ['scan_queue_2026_12', 'scan_queue_2027_01', 'scan_queue_2027_02'],
    );
    assert.deepEqual(plan.retention.dropCandidates.map((d) => d.partitionName), ['scan_queue_2026_07']);
    assert.deepEqual(plan.retention.retained.map((r) => r.partitionName), ['scan_queue_2026_12']);
    assert.equal(plan.shard.status, 'ok');
    assert.equal(plan.shard.tenantKey, 'acme');
    assert.ok(Number.isInteger(plan.shard.shardId) && plan.shard.shardId >= 0 && plan.shard.shardId < 16);
  });

  it('fail-closed control: malformed date, hostile table name, and missing existing-json exit 2 (not_checked)', () => {
    for (const args of [
      ['--start', '2026-99-99', '--json'],
      ['--table', 'scan_queue;DROP TABLE x', '--start', '2026-12-01', '--json'],
      ['--start', '2026-12-01', '--existing-json', '/tmp/does-not-exist-gt-s23.json', '--json'],
    ]) {
      const res = runCli(args);
      assert.equal(res.status, 2, `expected exit 2 for ${args.join(' ')}`);
      const body = JSON.parse(res.stdout);
      assert.equal(body.status, 'not_checked');
    }
  });
});

describe('KI 129 Mission Control queue.pause action & registry compliance', () => {
  const actions = loadControl('app/lib/control/actions.ts');
  const { registryProblems } = loadControl('app/lib/control/actions/registry.ts');
  const { makeFakeSql } = require('./control-harness');

  it('registryProblems(ACTIONS) is clean and queue.pause is registered with no step-up required', () => {
    assert.deepEqual(registryProblems(actions.ACTIONS), []);
    const spec = actions.findAction('queue.pause');
    assert.ok(spec, 'queue.pause must be registered');
    assert.equal(spec.role, 'operator');
    assert.equal(spec.stepUp, false);
    assert.deepEqual(spec.effects, []);
  });

  it('operator pauses and resumes with audit+event; viewer is refused 403; invalid input is 400', async () => {
    const fake = makeFakeSql();
    const controls = new Map();
    const origSql = fake.sql;
    const wrappedSql = (strings, ...values) => {
      const text = strings.join('?');
      if (/SELECT value FROM medic_controls/i.test(text)) {
        const val = controls.get(values[0]);
        return Promise.resolve(val === undefined ? [] : [{ value: val }]);
      }
      if (/INSERT INTO medic_controls/i.test(text)) {
        return {
          _run: () => { controls.set(values[0], values[1]); return []; },
          then(res, rej) { return Promise.resolve().then(() => this._run()).then(res, rej); },
        };
      }
      return origSql(strings, ...values);
    };
    wrappedSql.query = origSql.query.bind(origSql);
    wrappedSql.transaction = async (queries) => {
      const out = [];
      for (const q of queries) out.push(await q);
      return out;
    };

    const env = { CONTROL_AUDIT_KEY: KEY };
    const op = { login: 'craig', role: 'operator', sessionId: 'a'.repeat(64), ip: '127.0.0.1', ua: 'test' };
    const viewer = { login: 'bob', role: 'viewer', sessionId: 'b'.repeat(64), ip: '127.0.0.1', ua: 'test' };

    const denied = await actions.executeAction('queue.pause', { paused: true }, viewer, { sql: wrappedSql, env });
    assert.equal(denied.ok, false);
    assert.equal(denied.status, 403);

    const bad = await actions.executeAction('queue.pause', { paused: 'yes' }, op, { sql: wrappedSql, env });
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 400);

    const paused = await actions.executeAction('queue.pause', { paused: true, reason: 'incident drill' }, op, { sql: wrappedSql, env });
    assert.equal(paused.ok, true);
    assert.equal(controls.get('scan_queue_paused'), 'on');
    assert.equal(fake.db.audit.length, 1);
    assert.equal(fake.db.audit[0].action, 'queue.pause');
    assert.equal(fake.db.audit[0].after_state.paused, true);

    const resumed = await actions.executeAction('queue.pause', { paused: false }, op, { sql: wrappedSql, env });
    assert.equal(resumed.ok, true);
    assert.equal(controls.get('scan_queue_paused'), 'off');
    assert.equal(fake.db.audit.length, 2);
  });
});

describe('GT-F.121 /api/platform-status wires database.queueVacuum honestly', () => {
  it('returns database.queueVacuum PASSED when telemetry is readable and NOT CHECKED when DB is unavailable', async () => {
    const loadRoute = (dbImpl) => loadTsRoute('app/api/platform-status/route.ts', {
      'next/server': { NextResponse: { json: (body, init) => ({ body, init }) } },
      '../../../../src/core/deploy-lag': { readDeployLag: async () => ({ state: 'ok', live: 'a'.repeat(40), main: 'a'.repeat(40), behind_minutes: 0 }) },
      '@/app/lib/platform-siblings': { siblingUrlMap: () => ({}) },
      '@/app/lib/db': { getDb: dbImpl },
      '@/app/lib/tallrig-push-event-store': { lastTallrigDeploy: () => null },
      '@/app/lib/pull-deploy-status': { readLastPullDeploy: () => ({ result: 'up-to-date' }) },
      '@/app/lib/engine-build': { buildStamp: () => ({ version: '1.64.0', commit: 'a'.repeat(40), builtAt: 'now' }) },
      '@/app/lib/db-health': { readOldestTransactionAge: async () => ({ checked: true, seconds: 4, warn: false }) },
      '@/app/lib/migrate/status': { readSchemaStatus: async () => ({ status: 'current' }) },
      '@/app/lib/migrate/adapter': { fromSql: () => ({}) },
      '@/app/lib/control/migrate': { readConsoleSchemaStatus: async () => ({ status: 'current', applied: 1, latest: '0001_control_audit.sql' }) },
      '@/app/lib/platform-health-read': {
        readPlatformHealth: async () => ({ backups: { status: 'ok' }, selfScan: { status: 'ok' }, healthy: true, healthReasons: [], healthNotes: [] }),
      },
    }).GET();

    const healthySql = async (strings) => {
      const q = strings.join('?');
      if (/pg_stat_user_tables/.test(q)) {
        return [{ live_tuples: 250, dead_tuples: 5, last_autovacuum_at: new Date().toISOString() }];
      }
      if (/FROM scan_queue/.test(q)) return [{ finished_count: 12 }];
      return [{ oldest_idle_in_tx_sec: 4 }];
    };

    const okRes = await loadRoute(() => healthySql);
    assert.equal(okRes.body.database.queueVacuum.checked, true);
    assert.equal(okRes.body.database.queueVacuum.status, 'PASSED');
    assert.equal(okRes.body.database.queueVacuum.archival.finishedCount, 12);

    const noDbRes = await loadRoute(() => null);
    assert.equal(noDbRes.body.database.queueVacuum.checked, false);
    assert.equal(noDbRes.body.database.queueVacuum.status, 'NOT CHECKED');
  });
});

pgSuite('Bundle F-Queue real PostgreSQL 16 verification (GT-F.121, GT-S.22, GT-S.23, KI 129)', () => {
  const { sql } = pg;
  let seq = 0;

  const reset = async (concurrency = 4) => {
    await sql`DELETE FROM medic_controls WHERE key = 'scan_queue_paused'`;
    await sql`DELETE FROM scan_slots`;
    await sql`DELETE FROM scan_queue`;
    await store.ensureScanSlots(sql, { concurrency });
  };

  const nextSha = () => {
    seq += 1;
    return String(seq).padStart(40, '0');
  };

  before(async () => {
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
  });

  after(() => {
    gate.useAdapterForTests(null);
    pg.stop();
  });

  it('GT-F.121: readQueueVacuumHealth reads live PG16 stats, archival count, and trips BLOCKED on a held-open transaction', async () => {
    await reset(2);
    await store.enqueueScan({ eventId: 'vac-1', repository: 'vac/a', sha: nextSha(), sql });
    await store.enqueueScan({ eventId: 'vac-2', repository: 'vac/b', sha: nextSha(), sql });
    await sql`UPDATE scan_queue SET status = 'done', completed_at = NOW() - INTERVAL '48 hours' WHERE event_id IN ('vac-1', 'vac-2')`;
    await sql`VACUUM (ANALYZE) scan_queue`;

    const clean = await queueHealth.readQueueVacuumHealth(sql);
    assert.equal(clean.checked, true);
    assert.equal(clean.status, 'PASSED');
    assert.equal(clean.archival.status, 'PASSED');
    assert.equal(clean.archival.finishedCount, 2);
    assert.equal(clean.archival.requiresArchival, true);
    assert.equal(clean.archival.lockStrategy, 'FOR UPDATE SKIP LOCKED');

    // Positive control: hold an open idle-in-transaction session on PG16 and verify BLOCKED alert trips.
    const { Client } = require('../website/node_modules/pg');
    const holder = new Client({ connectionString: pg.url });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1');
      await new Promise((r) => setTimeout(r, 1200));
      const blocked = await queueHealth.readQueueVacuumHealth(sql, { thresholds: { maxIdleInTxSec: 0.5 } });
      assert.equal(blocked.checked, true);
      assert.equal(blocked.status, 'BLOCKED');
      assert.ok(blocked.violations.some((v) => v.checkId === 'queue_idle_in_tx_horizon'));
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      await holder.end();
    }

    // Fail-closed control: broken sql returns NOT CHECKED without leaking driver error text.
    const unreadable = await queueHealth.readQueueVacuumHealth(async () => { throw new Error('secret-host-10.0.0.9 failed'); });
    assert.equal(unreadable.checked, false);
    assert.equal(unreadable.status, 'NOT CHECKED');
    assert.doesNotMatch(unreadable.reason, /10\.0\.0\.9/);
  });

  it('GT-S.22: daily tenant quota admission control pair + fail-closed not_checked + burst fairness', async () => {
    await reset(2);
    const r1 = await store.enqueueScan({ eventId: 'q-1', repository: 'quotaorg/app1', sha: nextSha(), dailyQuota: 2, sql });
    const r2 = await store.enqueueScan({ eventId: 'q-2', repository: 'QuotaOrg/app2', sha: nextSha(), dailyQuota: 2, sql });
    assert.ok(r1.id && r2.id);

    // 3rd job for same tenant hits quota_exceeded and is NOT inserted.
    const r3 = await store.enqueueScan({ eventId: 'q-3', repository: 'quotaorg/app3', sha: nextSha(), dailyQuota: 2, sql });
    assert.equal(r3.id, null);
    assert.equal(r3.quota.allowed, false);
    assert.equal(r3.quota.status, 'quota_exceeded');
    assert.equal(r3.quota.remaining, 0);
    assert.equal(await store.getScanByEventId('q-3', sql), null);

    // Control: another tenant is still admitted cleanly.
    const other = await store.enqueueScan({ eventId: 'q-other', repository: 'otherorg/app', sha: nextSha(), dailyQuota: 2, sql });
    assert.ok(other.id);

    // Fail-closed control: unreadable quota store refuses enqueue with status not_checked.
    const broken = await store.enqueueScan({
      eventId: 'q-broken', repository: 'quotaorg/app4', sha: nextSha(), dailyQuota: 5,
      sql: async () => { throw new Error('db offline'); },
    });
    assert.equal(broken.id, null);
    assert.equal(broken.quota.allowed, false);
    assert.equal(broken.quota.status, 'not_checked');

    // Burst fairness: burst tenant holds 1 active slot -> fair candidate selects waiting tenant immediately.
    await reset(2);
    for (let i = 0; i < 15; i += 1) {
      await store.enqueueScan({ eventId: `burst-${i}`, repository: 'burstorg/repo', sha: nextSha(), sql });
    }
    await store.enqueueScan({ eventId: 'steady-1', repository: 'steadyorg/repo', sha: nextSha(), sql });
    const first = await store.claimNextJobOutcome(sql, { concurrency: 2 });
    assert.equal(first.job.repository, 'burstorg/repo');

    const candidate = await queueFairness.selectFairQueueCandidate(sql, { globalConcurrency: 2, perTenantCap: 1 });
    assert.equal(candidate.status, 'ok');
    assert.equal(candidate.tenant, 'steadyorg');
    assert.deepEqual(candidate.deferredByCap, ['burstorg']);

    const sim = queueFairness.simulateFairnessP95({
      jobs: [
        ...Array.from({ length: 12 }, (_, i) => ({ id: `b-${i}`, tenantId: 'burstorg', queuedAt: i * 10, durationMs: 1000 })),
        { id: 's-1', tenantId: 'steadyorg', queuedAt: 150, durationMs: 1000 },
      ],
      globalConcurrency: 2,
      perTenantCap: 1,
    });
    assert.ok(sim.fair.byTenant.steadyorg.p95WaitMs < sim.fifo.byTenant.steadyorg.p95WaitMs);
  });

  it('GT-S.23: concurrent shard-scoped SKIP LOCKED workers produce zero cross-shard claims and zero double claims', async () => {
    await reset(8);
    const shardCount = 4;
    const owners = [
      'alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot',
      'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima',
    ];
    const expectedShardByEvent = new Map();
    for (const owner of owners) {
      const eventId = `sh-${owner}`;
      const shard = store.assignTenantShard(`${owner}/repo`, { shardCount });
      assert.equal(shard.status, 'ok');
      expectedShardByEvent.set(eventId, shard.shardId);
      const res = await store.enqueueScan({ eventId, repository: `${owner}/repo`, sha: nextSha(), shardCount, sql });
      assert.ok(res.id);
    }

    const drainWorker = async (assignedShards) => {
      const claimed = [];
      for (let i = 0; i < 20; i += 1) {
        const out = await store.claimNextJobInShards(sql, { assignedShards, concurrency: 8 });
        if (!out.job) break;
        claimed.push(out.job);
        await store.markDone(out.job.id, { status: 'complete' }, sql, { claim: store.claimOf(out.job) });
      }
      return claimed;
    };

    const [workerAClaims, workerBClaims] = await Promise.all([
      drainWorker([0, 1]),
      drainWorker([2, 3]),
    ]);

    const parseMeta = (m) => (typeof m === 'string' ? JSON.parse(m) : (m || {}));
    for (const job of workerAClaims) {
      const shardKey = parseMeta(job.metadata).shardKey;
      assert.ok([0, 1].includes(shardKey), `workerA cross-shard claim: ${shardKey}`);
      assert.equal(shardKey, expectedShardByEvent.get(job.event_id));
    }
    for (const job of workerBClaims) {
      const shardKey = parseMeta(job.metadata).shardKey;
      assert.ok([2, 3].includes(shardKey), `workerB cross-shard claim: ${shardKey}`);
      assert.equal(shardKey, expectedShardByEvent.get(job.event_id));
    }
    const allIds = [...workerAClaims, ...workerBClaims].map((j) => j.event_id);
    assert.equal(new Set(allIds).size, owners.length, 'every job claimed exactly once across disjoint shard workers');

    // Fail-closed control: empty/invalid assignedShards returns not_checked.
    const invalid = await store.claimNextJobInShards(sql, { assignedShards: [], concurrency: 4 });
    assert.equal(invalid.status, 'not_checked');
    assert.equal(invalid.job, null);
  });

  it('KI 129 (closes GT-S.5): scan_queue_paused control pair (DB + env + worker tick) never drops jobs and answers not checked: paused', async () => {
    await reset(2);
    await store.enqueueScan({ eventId: 'p-1', repository: 'pauseorg/a', sha: nextSha(), shardCount: 4, sql });
    await store.enqueueScan({ eventId: 'p-2', repository: 'pauseorg/b', sha: nextSha(), shardCount: 4, sql });

    // Pause via DB control flag
    const setRes = await queuePause.setScanQueuePaused(sql, true);
    assert.equal(setRes.paused, true);
    assert.equal(setRes.reason, 'not checked: paused');

    const state = await queuePause.readScanQueuePauseState(sql);
    assert.equal(state.checked, true);
    assert.equal(state.paused, true);
    assert.equal(state.source, 'database');
    assert.equal(state.reason, 'not checked: paused');

    // Claim path refuses to claim and answers "not checked: paused"
    const pausedOut = await store.claimNextJobOutcome(sql, { concurrency: 2 });
    assert.equal(pausedOut.job, null);
    assert.equal(pausedOut.deferred, 'paused');
    assert.equal(pausedOut.notChecked, true);
    assert.equal(pausedOut.reason, 'not checked: paused');
    assert.equal(await store.claimNextJob(sql, { concurrency: 2 }), null);

    // Shard-scoped claim also respects the kill switch
    const pausedShard = await store.claimNextJobInShards(sql, { assignedShards: [0, 1, 2, 3], concurrency: 2 });
    assert.equal(pausedShard.job, null);
    assert.equal(pausedShard.deferred, 'paused');
    assert.equal(pausedShard.notChecked, true);
    assert.equal(pausedShard.reason, 'not checked: paused');

    // Enqueue while paused STILL stores jobs durably (never drops!) and reports queuePaused
    const enqWhilePaused = await store.enqueueScan({
      eventId: 'p-3', repository: 'pauseorg/c', sha: nextSha(), checkPaused: true, sql,
    });
    assert.ok(enqWhilePaused.id);
    assert.equal(enqWhilePaused.queuePaused, true);
    assert.equal(await store.getQueueDepth(sql), 3, 'all 3 jobs remain durably queued while paused');

    // Worker tick reports paused (not idle, never drops)
    const tickPaused = await runWorkerTick({
      sql,
      queueStore: store,
      runScan: async () => { throw new Error('must not execute while paused'); },
      sendCallback: async () => ({ ok: true }),
    });
    assert.equal(tickPaused.ok, true);
    assert.equal(tickPaused.deferred, 'paused');
    assert.equal(tickPaused.notChecked, true);
    assert.equal(tickPaused.pauseReason, 'not checked: paused');
    assert.equal(tickPaused.idle, undefined);

    // Unpause control: claiming resumes and drains queued jobs
    await queuePause.setScanQueuePaused(sql, false);
    const envPaused = await store.claimNextJobOutcome(sql, { concurrency: 2, env: { GATETEST_SCAN_QUEUE_PAUSED: '1' } });
    assert.equal(envPaused.job, null);
    assert.equal(envPaused.deferred, 'paused');
    assert.equal(envPaused.reason, 'not checked: paused');

    const claimed = await store.claimNextJobOutcome(sql, { concurrency: 2, env: { GATETEST_SCAN_QUEUE_PAUSED: '0' } });
    assert.ok(claimed.job);
    assert.equal(claimed.job.event_id, 'p-1');
  });
});
