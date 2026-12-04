'use strict';
// GT-F.302 / KI 245: a hosted scan deferred for memory (`engine:memory-budget`)
// keeps its attempts (never increments toward MAX_ATTEMPTS) and frees its slot,
// while real failures still spend attempts and dead-letter at MAX_ATTEMPTS.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');

const lib = (f) => path.resolve(__dirname, '..', 'website', 'app', 'lib', f);
const store = require(lib('scan-queue-store.js'));
const { runWorkerTick } = require(lib('scan-worker.js'));
const {
  ENGINE_REASONS,
  MEMORY_BUDGET_NOT_CHECKED,
  isMemoryDeferralReason,
  isMemoryDeferralResult,
} = require(lib('scan-memory-budget.js'));

const MIGRATIONS = path.join(__dirname, '..', 'website', 'migrations', 'schema');
const pg = startLocalPg();
const pgSkip = pg.available ? false : `not checked: ${pg.reason}`;
const pgSuite = !pgSkip ? describe : (name) => (process.env.GATETEST_REQUIRE_PG === '1'
  ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${pgSkip}`); })
  : it(name, { skip: pgSkip }, () => {}));

const engineResult = (reason) => ({
  status: 'failed', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 15,
  error: ENGINE_REASONS[reason].text, notCheckedReason: reason,
  engineMeta: { engineReason: reason, notCheckedReason: reason },
});

const completeResult = () => ({
  status: 'complete', modules: [{ name: 'security', status: 'passed', findings: [] }],
  totalModules: 1, completedModules: 1, totalIssues: 0, totalFixed: 0, duration: 40,
});

describe('GT-F.302: memory-budget deferral classifier control pair', () => {
  it('recognises engine:memory-budget and rejects real failure or terminal reasons', () => {
    assert.equal(isMemoryDeferralReason('engine:memory-budget'), true);
    assert.equal(isMemoryDeferralResult(engineResult(MEMORY_BUDGET_NOT_CHECKED)), true);
    assert.equal(isMemoryDeferralResult({ engineMeta: { engineReason: 'engine:memory-budget' } }), true);
    for (const r of ['engine:crashed', 'engine:out-of-memory', 'engine:timeout', 'engine:could-not-start', 'engine:busy', 'engine:result-too-large']) {
      assert.equal(isMemoryDeferralReason(r), false, r);
      assert.equal(isMemoryDeferralResult(engineResult(r)), false, r);
    }
    assert.equal(isMemoryDeferralResult(completeResult()), false);
    assert.equal(isMemoryDeferralResult(null), false);
  });
});

describe('GT-F.302: runWorkerTick memory deferral vs real failure (unit control pair)', () => {
  const makeDouble = (job) => {
    const calls = { deferForMemory: [], markFailed: [] };
    return {
      calls,
      reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
      claimNextJobOutcome: async () => ({ job, deferred: null, concurrency: 1 }),
      deferForMemory: async (id, err, _sql, opts) => { calls.deferForMemory.push({ id, err, opts }); return { updated: true, stale: false }; },
      markFailed: async (id, err, willRetry, _sql, opts) => { calls.markFailed.push({ id, err, willRetry, opts }); return { updated: true, stale: false }; },
      markDone: async () => ({ updated: true, stale: false }),
      markNotChecked: async () => ({ updated: true, stale: false }),
    };
  };

  it('defers repo-host and api-git jobs on engine:memory-budget even at attempts === MAX_ATTEMPTS', async () => {
    for (const job of [
      { id: 10, host: 'gluecron', repository: 'o/r', sha: 'a'.repeat(40), ref: 'refs/heads/main', attempts: store.MAX_ATTEMPTS },
      { id: 11, host: 'api', repository: 'https://github.com/o/r', sha: 'b'.repeat(40), ref: null, attempts: store.MAX_ATTEMPTS, metadata: { url: 'https://github.com/o/r' } },
    ]) {
      const qs = makeDouble(job);
      let callbacks = 0;
      const out = await runWorkerTick({
        sql: async () => [], queueStore: qs, runScan: async () => engineResult(MEMORY_BUDGET_NOT_CHECKED),
        sendCallback: async () => { callbacks += 1; },
      });
      assert.equal(out.ok, true);
      assert.equal(out.deferred, 'memory-budget');
      assert.equal(out.claimed, false);
      assert.equal(out.willRetry, true);
      assert.equal(out.attempts, store.MAX_ATTEMPTS - 1);
      assert.equal(qs.calls.deferForMemory.length, 1);
      assert.equal(qs.calls.markFailed.length, 0);
      assert.equal(callbacks, 0);
      assert.match(qs.calls.deferForMemory[0].err, /was deferred for lack of free memory/);
    }
  });

  it('control: real failure at MAX_ATTEMPTS still calls markFailed(willRetry=false) and dead-letters', async () => {
    const job = { id: 12, host: 'gluecron', repository: 'o/r', sha: 'c'.repeat(40), ref: 'refs/heads/main', attempts: store.MAX_ATTEMPTS };
    const qs = makeDouble(job);
    let callbacks = 0;
    const out = await runWorkerTick({
      sql: async () => [], queueStore: qs, runScan: async () => engineResult('engine:crashed'),
      sendCallback: async () => { callbacks += 1; },
    });
    assert.equal(out.ok, false);
    assert.equal(out.willRetry, false);
    assert.equal(qs.calls.deferForMemory.length, 0);
    assert.equal(qs.calls.markFailed.length, 1);
    assert.equal(qs.calls.markFailed[0].willRetry, false);
    assert.equal(callbacks, 1);
  });
});

pgSuite('GT-F.302: real PostgreSQL control pair (queue + slots + worker)', () => {
  const { sql } = pg;
  before(async () => {
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
  });
  after(() => { gate.useAdapterForTests(null); pg.stop(); });
  beforeEach(async () => {
    await sql`DELETE FROM scan_slots`;
    await sql`DELETE FROM scan_queue`;
    await store.ensureScanSlots(sql, { concurrency: 1 });
  });

  const enqueue = (eventId) => store.enqueueScan({ eventId, repository: 'org/repo', sha: 'd'.repeat(40), ref: 'refs/heads/main', host: 'gluecron', sql });
  const rowOf = async (id) => (await sql`SELECT id, status, attempts, last_error FROM scan_queue WHERE id = ${id}`)[0];
  const heldSlots = async () => (await sql`SELECT COUNT(*)::int AS n FROM scan_slots WHERE job_id IS NOT NULL`)[0].n;
  const dueNow = (id) => sql`UPDATE scan_queue SET next_run_at = NOW() - interval '1 second' WHERE id = ${id}`;

  it('repeated memory deferrals (> MAX_ATTEMPTS) keep attempts at 0, free slots, and let the scan complete later', async () => {
    const { id } = await enqueue('mem-defer-repeat');
    let callbacks = 0;
    for (let i = 0; i < store.MAX_ATTEMPTS + 2; i += 1) {
      await dueNow(id);
      const tick = await runWorkerTick({
        sql, queueStore: store, runScan: async () => engineResult(MEMORY_BUDGET_NOT_CHECKED),
        sendCallback: async () => { callbacks += 1; },
      });
      assert.equal(tick.deferred, 'memory-budget');
      assert.equal(tick.attempts, 0);
      const r = await rowOf(id);
      assert.equal(r.status, 'queued');
      assert.equal(r.attempts, 0, `deferral #${i + 1} must not increment attempts`);
      assert.match(r.last_error, /was deferred for lack of free memory/);
      assert.equal(await heldSlots(), 0, 'slot must be released on deferral');
      assert.equal(callbacks, 0);
    }
    await dueNow(id);
    const done = await runWorkerTick({
      sql, queueStore: store, runScan: async () => completeResult(),
      sendCallback: async () => { callbacks += 1; return { delivery: 'delivered', status: 200 }; },
    });
    assert.equal(done.ok, true);
    assert.equal(done.ran, id);
    assert.deepEqual({ s: (await rowOf(id)).status, a: (await rowOf(id)).attempts, cb: callbacks }, { s: 'done', a: 1, cb: 1 });
  });

  it('control: real failures spend attempts 1..MAX_ATTEMPTS, memory deferral at attempt 5 preserves 4, next real failure dead-letters', async () => {
    const { id } = await enqueue('real-fail-cap');
    let callbacks = 0;
    for (let i = 1; i < store.MAX_ATTEMPTS; i += 1) {
      await dueNow(id);
      const tick = await runWorkerTick({ sql, queueStore: store, runScan: async () => engineResult('engine:crashed'), sendCallback: async () => { callbacks += 1; } });
      assert.equal(tick.willRetry, true);
      assert.equal((await rowOf(id)).attempts, i);
      assert.equal((await rowOf(id)).status, 'queued');
    }
    await dueNow(id);
    const deferred = await runWorkerTick({ sql, queueStore: store, runScan: async () => engineResult(MEMORY_BUDGET_NOT_CHECKED), sendCallback: async () => { callbacks += 1; } });
    assert.equal(deferred.deferred, 'memory-budget');
    assert.equal((await rowOf(id)).attempts, store.MAX_ATTEMPTS - 1, 'deferral at 5th claim restores attempts to 4');
    assert.equal((await rowOf(id)).status, 'queued');
    assert.equal(callbacks, 0);
    await dueNow(id);
    const dead = await runWorkerTick({ sql, queueStore: store, runScan: async () => engineResult('engine:crashed'), sendCallback: async () => { callbacks += 1; } });
    assert.equal(dead.willRetry, false);
    assert.equal((await rowOf(id)).attempts, store.MAX_ATTEMPTS);
    assert.equal((await rowOf(id)).status, 'dead');
    assert.equal(await heldSlots(), 0);
    assert.equal(callbacks, 1);
  });

  it('stale-claim guard: a late deferForMemory never decrements or releases a newer claim', async () => {
    const { id } = await enqueue('mem-stale');
    const c1 = await store.claimNextJobOutcome(sql, { concurrency: 1 });
    await sql`UPDATE scan_queue SET attempts = 2 WHERE id = ${id}`;
    await sql`UPDATE scan_slots SET attempts = 2 WHERE job_id = ${id}`;
    const staleOut = await store.deferForMemory(id, 'late deferral', sql, { claim: store.claimOf(c1.job) });
    assert.deepEqual(staleOut, { updated: false, stale: true });
    assert.deepEqual({ s: (await rowOf(id)).status, a: (await rowOf(id)).attempts, h: await heldSlots() }, { s: 'running', a: 2, h: 1 });
  });
});
