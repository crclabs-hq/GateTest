'use strict';

// =============================================================================
// GT-F.120 REAL POSTGRESQL 16 PROOF: PG LISTEN/NOTIFY + LONG-LIVED SCAN WORKER
// =============================================================================
// Runs the real scan-queue-store (`enqueueScan` -> standalone `pg_notify` after
// commit, `claimNextJobOutcome` via FOR UPDATE SKIP LOCKED, `heartbeatSlot`,
// `markDone`) wired to `createScanQueueListener` (`pg` Client `LISTEN`) and
// `createLongLivedScanWorker` against a real throwaway PostgreSQL 16 server.
// Reports NOT CHECKED when PG16 binaries are absent; GATETEST_REQUIRE_PG=1 turns
// that into a hard failure.
// =============================================================================

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { startLocalPg } = require('../helpers/pg-local');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const { createSql, closePools } = require('../../website/app/lib/db-driver');
const gate = require('../../website/app/lib/migrate/require-schema');
const store = require('../../website/app/lib/scan-queue-store');
const { createLongLivedScanWorker } = require('../../src/core/long-lived-scan-worker');

const MIGRATIONS = path.join(__dirname, '..', '..', 'website', 'migrations', 'schema');
const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# scan-queue-notify-pg: ${skip}\n`);

const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

const defer = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const awaitWithin = (promise, ms, label) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
  Promise.resolve(promise).then(
    (v) => { clearTimeout(timer); resolve(v); },
    (e) => { clearTimeout(timer); reject(e); },
  );
});

suite('[GT-F.120] real PostgreSQL 16 LISTEN/NOTIFY + long-lived worker loop', () => {
  const SHA = 'b'.repeat(40);
  let sql;

  before(async () => {
    const mig = await runMigrations(fromUrl(pg.url), MIGRATIONS);
    assert.equal(mig.status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
    sql = createSql(pg.url);
    await store.ensureScanQueueTable(sql, { concurrency: 2 });
  });

  after(async () => {
    await closePools();
    gate.useAdapterForTests(null);
    pg.stop();
  });

  async function resetQueue() {
    await sql`DELETE FROM scan_queue`;
    await sql`UPDATE scan_slots SET job_id = NULL, attempts = NULL, claimed_at = NULL`;
  }

  it('Positive Control: real PG NOTIFY wakes idling worker (<500ms vs 5000ms poll), claims via SKIP LOCKED, heartbeats slot, marks done', async () => {
    await resetQueue();

    const receivedEvents = [];
    const listener = store.createScanQueueListener({
      connectionString: pg.url,
      onWake: (ev) => { receivedEvents.push(ev); },
    });
    const started = await listener.start();
    assert.deepEqual([started.ok, started.connected, started.status], [true, true, 'CONNECTED']);

    const idleReached = defer();
    const jobDone = defer();
    const heartbeats = [];
    let emptyPolls = 0;

    const worker = createLongLivedScanWorker({
      workerId: 'pg16-worker-1',
      pollMinMs: 5000,
      pollMaxMs: 10000,
      heartbeatIntervalMs: 30,
      wakeSource: listener,
      claimNextJob: async () => {
        const out = await store.claimNextJobOutcome(sql, { concurrency: 2 });
        if (!out.job) {
          emptyPolls += 1;
          if (emptyPolls === 1) idleReached.resolve();
          return null;
        }
        return out.job;
      },
      renewLease: async (jobId) => {
        const alive = await store.heartbeatSlot(sql, { attempts: 1 }, jobId);
        heartbeats.push({ jobId, alive });
        return alive ? { ok: true } : { ok: false, lost: true };
      },
      executeJob: async (job) => {
        await new Promise((r) => setTimeout(r, 75));
        return { scanned: job.repository, sha: job.sha, issues: 0 };
      },
      completeJob: async (jobId, result) => {
        const res = await store.markDone(jobId, result, sql, { claim: { attempts: 1 } });
        assert.equal(res.updated, true);
        jobDone.resolve({ jobId, result, completedAt: Date.now() });
      },
    });

    const run = worker.start();
    let out;
    let closed;
    try {
      await idleReached.promise;
      // Allow worker to enter its 5000ms idle sleep.
      await new Promise((r) => setTimeout(r, 40));

      const t0 = Date.now();
      const enq = await store.enqueueScan({
        eventId: 'pg16-notify-1',
        repository: 'acme/real-pg',
        sha: SHA,
        host: 'github',
        notify: true,
        sql,
      });
      const finished = await awaitWithin(jobDone.promise, 3000, 'real PG notify job');
      const totalMs = finished.completedAt - t0;

      assert.equal(enq.duplicate, false);
      assert.equal(enq.notified, true);
      assert.equal(String(finished.jobId), String(enq.id));
      assert.ok(totalMs < 1500, `expected PG NOTIFY wake+claim+heartbeat+done << 5000ms poll, got ${totalMs}ms`);
      assert.ok(receivedEvents.length >= 1, 'real PG LISTEN client must have received NOTIFY');
      assert.equal(receivedEvents[0].channel, store.SCAN_QUEUE_NOTIFY_CHANNEL);
      assert.equal(String(receivedEvents[0].parsedPayload.id), String(enq.id));
      assert.ok(heartbeats.length >= 1 && heartbeats.every((h) => h.alive === true), 'heartbeatSlot must refresh the held slot');
      assert.ok(worker.getWakeStats().wakes >= 1);

      const [row] = await sql`SELECT status, attempts, completed_at IS NOT NULL AS done FROM scan_queue WHERE id = ${enq.id}`;
      assert.deepEqual(row, { status: 'done', attempts: 1, done: true });
      const held = await sql`SELECT COUNT(*)::int AS n FROM scan_slots WHERE job_id IS NOT NULL`;
      assert.equal(held[0].n, 0, 'slot freed atomically on markDone');

      // Duplicate enqueue (ON CONFLICT DO NOTHING) must emit zero additional notifications.
      const countBeforeDup = receivedEvents.length;
      const dup = await store.enqueueScan({
        eventId: 'pg16-notify-1',
        repository: 'acme/real-pg',
        sha: SHA,
        host: 'github',
        notify: true,
        sql,
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(dup.duplicate, true);
      assert.equal(receivedEvents.length, countBeforeDup, 'duplicate enqueue must not emit PG NOTIFY');
    } finally {
      await worker.stop();
      out = await run;
      closed = await listener.close();
    }
    assert.equal(closed.closed, true);
    assert.equal(out.status, 'PASSED');
    assert.equal(out.metrics.completed, 1);
  });

  it('Negative Control: after listener closes, poll fallback still drains newly enqueued PG rows', async () => {
    await resetQueue();

    const listener = store.createScanQueueListener({ connectionString: pg.url });
    try {
      assert.equal((await listener.start()).connected, true);
    } finally {
      await listener.close();
    }

    const completed = defer();
    const worker = createLongLivedScanWorker({
      workerId: 'pg16-fallback',
      pollMinMs: 25,
      pollMaxMs: 50,
      wakeSource: listener,
      claimNextJob: async () => (await store.claimNextJobOutcome(sql, { concurrency: 2 })).job,
      executeJob: async (job) => ({ ok: true, id: job.id }),
      completeJob: async (jobId, res) => {
        await store.markDone(jobId, res, sql, { claim: { attempts: 1 } });
        completed.resolve(jobId);
      },
    });

    const run = worker.start();
    let out;
    try {
      const enq = await store.enqueueScan({
        eventId: 'pg16-fallback-1',
        repository: 'acme/fallback',
        sha: SHA,
        host: 'github',
        notify: true,
        sql,
      });
      assert.equal(enq.duplicate, false);
      assert.equal(enq.notified, true);

      const doneId = await awaitWithin(completed.promise, 2000, 'real PG poll-fallback job');
      assert.equal(String(doneId), String(enq.id));
    } finally {
      await worker.stop();
      out = await run;
    }
    assert.equal(out.status, 'PASSED');
    assert.equal(out.metrics.completed, 1);
  });
});
