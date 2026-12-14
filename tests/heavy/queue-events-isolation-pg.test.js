// =============================================================================
// A CONSOLE TABLE NEVER REACHES A SCAN TRANSITION (ADR-015 A06, review ruling)
// =============================================================================
// Real PostgreSQL (tests/helpers/pg-local.js, one psql session per call, untyped
// parameters like the Neon driver). Each of the transitions of the hosted scan
// queue runs in four worlds; its return value, the row it leaves, the slot it
// frees and the number of rows must be the same in all of them:
//   A  no console tables, events not requested        (what main does)
//   B  no console tables at all, events requested     (production's likely state)
//   C  control_events present but refusing every insert (planted CHECK)
//   D  control_events present and writable            (the event appears AFTER the transition)
// Transitions: enqueue, claim, done, retry, dead, not_checked, reclaim.
// No PostgreSQL 16+: NOT CHECKED; GATETEST_REQUIRE_PG=1 makes that a failure.
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('../helpers/pg-local');
const store = require('../../website/app/lib/scan-queue-store.js');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');
const { loadControl } = require('../control-harness');

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# queue-events-isolation-pg: ${skip}\n`);
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

suite('scan transitions are independent of the console tables', () => {
  const { sql } = pg;
  const SHA = 'c'.repeat(40);
  const warn = console.warn;
  let seq = 0;

  before(async () => {
    assert.equal((await runMigrations(fromUrl(pg.url), path.join(__dirname, '..', '..', 'website', 'migrations', 'schema'))).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
    await store.ensureScanQueueTable(sql, { concurrency: 2 });
    console.warn = () => {}; // the dropped-event warnings are the expected output of worlds B and C
  });
  after(() => { console.warn = warn; gate.useAdapterForTests(null); pg.stop(); });

  const reset = async () => {
    await sql`DELETE FROM scan_queue`;
    await sql`UPDATE scan_slots SET job_id = NULL, attempts = NULL, claimed_at = NULL`;
  };
  const snap = async (id) => {
    const [r] = await sql`SELECT status, attempts, last_error IS NOT NULL AS has_error FROM scan_queue WHERE id = ${id}`;
    const held = (await sql`SELECT COUNT(*)::int AS n FROM scan_slots WHERE job_id IS NOT NULL`)[0].n;
    const rows = (await sql`SELECT COUNT(*)::int AS n FROM scan_queue`)[0].n;
    return { ...r, slotsHeld: held, rows };
  };
  const enqueue = (emit) => store.enqueueScan({ eventId: `iso-${seq += 1}`, repository: 'o/r', sha: SHA, sql, emit });
  const claimed = async (emit) => {
    await reset();
    const { id } = await enqueue(false);
    const { job } = await store.claimNextJobOutcome(sql, { concurrency: 2, emit });
    assert.equal(job.id, id);
    return job;
  };

  /** Run every transition once and return what each left behind (ids are normalised away). */
  async function runAll(emit) {
    const out = {};
    await reset();
    const e = await enqueue(emit);
    out.enqueue = { duplicate: e.duplicate, ...(await snap(e.id)) };

    const job = await claimed(emit);
    out.claim = { attempts: job.attempts, ...(await snap(job.id)) };

    let j = await claimed(emit);
    out.done = { ret: await store.markDone(j.id, { ok: 1 }, sql, { claim: store.claimOf(j), emit }), ...(await snap(j.id)) };
    out.doneStale = { ret: await store.markDone(j.id, { ok: 1 }, sql, { claim: { attempts: 9 }, emit }), ...(await snap(j.id)) };

    j = await claimed(emit);
    out.retry = { ret: await store.markFailed(j.id, 'boom', true, sql, { claim: store.claimOf(j), emit }), ...(await snap(j.id)) };

    j = await claimed(emit);
    out.dead = { ret: await store.markFailed(j.id, 'boom', false, sql, { claim: store.claimOf(j), emit }), ...(await snap(j.id)) };

    j = await claimed(emit);
    out.notChecked = { ret: await store.markNotChecked(j.id, 'why', sql, { claim: store.claimOf(j), emit }), ...(await snap(j.id)) };

    j = await claimed(emit);
    await sql`UPDATE scan_queue SET started_at = NOW() - make_interval(mins => ${store.STUCK_RUNNING_MINUTES + 1}::int) WHERE id = ${j.id}`;
    const rec = await store.reclaimStuck(sql, { emit });
    out.reclaim = { requeued: rec.requeued, dead: rec.deadLettered.length, ...(await snap(j.id)) };
    return out;
  }

  const EXPECT = {
    enqueue: 'queued', claim: 'running', done: 'done', doneStale: 'done', retry: 'queued', dead: 'dead', notChecked: 'not_checked', reclaim: 'queued',
  };
  const eventKinds = async () => (await sql`SELECT kind FROM control_events ORDER BY id`).map((r) => r.kind);
  let baseline;

  it('world A (main\'s behaviour, no console tables): every transition does its work once', async () => {
    // Unified schema migrations create control_events; drop it explicitly to simulate world A/B (no console tables).
    await sql`DROP TABLE IF EXISTS control_events`;
    assert.equal((await sql`SELECT to_regclass('control_events') IS NULL AS gone`)[0].gone, true, 'control: the console tables are really absent');
    baseline = await runAll(false);
    for (const [name, status] of Object.entries(EXPECT)) assert.equal(baseline[name].status, status, name);
    assert.equal(baseline.claim.attempts, 1, 'claimed once');
    assert.equal(baseline.claim.slotsHeld, 1);
    assert.equal(baseline.done.slotsHeld, 0, 'the slot is freed with the transition');
    assert.deepEqual([baseline.done.ret.updated, baseline.doneStale.ret.stale], [true, true]);
    assert.deepEqual([baseline.reclaim.requeued, baseline.reclaim.dead], [1, 0]);
  });

  it('consoleSchemaState on a real pg Pool client: empty ledger is N pending, no ledger is "ledger missing"; one SELECT, nothing created', async () => {
    const { createSql, closePools } = require('../../website/app/lib/db-driver.js');
    const migrate = loadControl('app/lib/control/migrate.ts');
    migrate.resetConsoleSchemaCache();
    const real = createSql(pg.url);
    const seen = [];
    const counted = (strings, ...v) => { seen.push(strings.join('?').replace(/\s+/g, ' ')); return real(strings, ...v); };
    const savedRows = await sql`SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version`;
    try {
      const dir = path.join(__dirname, '..', '..', 'website', 'migrations', 'schema');
      await sql`TRUNCATE schema_migrations`;
      const empty = await migrate.consoleSchemaState(counted, { dir });
      assert.equal(empty.state, 'not_checked');
      assert.match(empty.reason, /^\d+ pending \(first 0001_baseline\.sql\)$/);
      seen.length = 0;
      await sql`DROP TABLE schema_migrations`;
      const r = await migrate.consoleSchemaState(counted, { dir });
      assert.deepEqual(r, { state: 'not_checked', reason: 'ledger missing' });
      assert.deepEqual(seen, ['SELECT version, name, checksum FROM schema_migrations ORDER BY version'], 'one read: no lock, no DDL');
      assert.equal((await sql`SELECT to_regclass('public.schema_migrations') IS NULL AS gone`)[0].gone, true, 'the check created nothing');
    } finally {
      await sql`CREATE TABLE IF NOT EXISTS schema_migrations (version INT PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`;
      for (const row of savedRows) {
        await sql`INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (${row.version}, ${row.name}, ${row.checksum}, ${row.applied_at}) ON CONFLICT (version) DO NOTHING`;
      }
      await closePools();
    }
  });

  it('world B (no console tables, events requested): identical results, no error, nothing doubled', async () => {
    assert.deepEqual(await runAll(true), baseline);
  });

  it('world C (control_events present but refusing inserts): identical results, the event is dropped, nothing retried', async () => {
    await sql`CREATE TABLE control_events (id BIGSERIAL PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT NOW(), kind TEXT NOT NULL, actor TEXT NOT NULL, host TEXT, data JSONB NOT NULL DEFAULT '{}'::jsonb, CONSTRAINT refuse_all CHECK (false))`;
    assert.deepEqual(await runAll(true), baseline);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM control_events`)[0].n, 0);
  });

  it('a sink counts what the feed did, and a hung event write costs a bounded time', async () => {
    const sink = { written: 0, dropped: 0, reason: null };
    await reset();
    const { id } = await enqueue(false);
    const { job } = await store.claimNextJobOutcome(sql, { concurrency: 2, emit: true, sink });
    assert.equal(job.id, id);
    assert.deepEqual([sink.written, sink.dropped], [0, 1]);
    assert.ok(sink.reason);
  });

  it('world D (control_events writable): the same results, and each event appears after its transition', async () => {
    await sql`ALTER TABLE control_events DROP CONSTRAINT refuse_all`;
    await sql`DELETE FROM control_events`;
    assert.deepEqual(await runAll(true), baseline);
    const kinds = await eventKinds();
    for (const k of ['queue.enqueued', 'queue.claimed', 'queue.done', 'queue.retry', 'queue.dead', 'queue.not_checked', 'queue.reclaimed']) {
      assert.ok(kinds.includes(k), `${k} was emitted`);
    }
    assert.equal(kinds.filter((k) => k === 'queue.done').length, 1, 'the stale write emitted nothing');
    const [first] = await sql`SELECT data FROM control_events WHERE kind = 'queue.claimed' ORDER BY id LIMIT 1`;
    assert.deepEqual(Object.keys(typeof first.data === 'string' ? JSON.parse(first.data) : first.data).sort(), ['attempts', 'id'], 'invalidation only');
  });

  it('a HUNG event insert (table locked by another session): the transition has committed, the call returns inside the bound, the breaker skips the rest, no late duplicate', async () => {
    await reset();
    const { id } = await enqueue(false);
    const { job } = await store.claimNextJobOutcome(sql, { concurrency: 2 });
    assert.equal(job.id, id);
    await sql`DELETE FROM control_events`;

    const holder = pg.openSession();
    await holder.ready;
    const held = holder.sql({ hold: 4 })`LOCK TABLE control_events IN ACCESS EXCLUSIVE MODE`;
    try {
      for (let i = 0; i < 50; i += 1) { // wait until the lock is really granted
        const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM pg_locks WHERE mode = 'AccessExclusiveLock' AND granted AND relation = 'control_events'::regclass`;
        if (n > 0) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const sink = { written: 0, dropped: 0, reason: null };
      const t0 = Date.now();
      const out = await store.markDone(job.id, { ok: 1 }, sql, { claim: store.claimOf(job), emit: true, sink });
      const took = Date.now() - t0;
      assert.equal(out.updated, true);
      assert.ok(took < 2500, `returned in ${took} ms`);
      assert.ok(took >= 900, `waited the bound (${took} ms), not less`);
      const row = (await sql`SELECT status FROM scan_queue WHERE id = ${job.id}`)[0];
      assert.equal(row.status, 'done', 'the transition had already committed');
      assert.equal((await sql`SELECT COUNT(*)::int AS n FROM scan_slots WHERE job_id IS NOT NULL`)[0].n, 0, 'and the slot is free');
      assert.deepEqual([sink.written, sink.dropped, sink.reason, sink.tripped], [0, 1, 'event write timed out', true]);

      const t1 = Date.now();
      await store.emitQueueEvent(sql, 'queue.skipme', job.id, 1, undefined, sink);
      assert.ok(Date.now() - t1 < 200, 'the breaker skips without waiting');
      assert.deepEqual([sink.dropped, sink.skipped, sink.skippedReason], [2, 1, 'skipped after first drop']);
    } finally {
      await held.catch(() => {});
      await holder.close();
    }
    await new Promise((r) => setTimeout(r, 500)); // the abandoned insert may land once the lock is gone
    const kinds = (await sql`SELECT kind FROM control_events WHERE kind IN ('queue.done', 'queue.skipme')`).map((r) => r.kind);
    assert.equal(kinds.filter((k) => k === 'queue.skipme').length, 0, 'a skipped event is never written');
    assert.ok(kinds.filter((k) => k === 'queue.done').length <= 1, 'the abandoned insert lands at most once');
  });
});
