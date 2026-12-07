'use strict';

/**
 * Control-pair + real PostgreSQL verification for:
 *   - [GT-F.123] Atomic AI spend reservation / settlement / release (server-spend-guard.js)
 *   - [GT-F.122] Per-tenant concurrency cap + round-robin claiming (scan-queue-store.js)
 *   - [GT-4.6]   Per-scan compute metering in usage_events (usage-ledger.js + migration 0015)
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const guard = require('../website/app/lib/server-spend-guard');
const queueStore = require('../website/app/lib/scan-queue-store');
const Ledger = require('../website/app/lib/usage-ledger');
const { buildComputeUsageEvent } = require('../src/core/compute-metering-tier');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const { createSql, closePools } = require('../website/app/lib/db-driver');
const schemaGate = require('../website/app/lib/migrate/require-schema');
const schemaLedger = require('./helpers/schema-ledger');
const { startLocalPg } = require('./helpers/pg-local');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'website', 'migrations', 'schema');
const T0 = new Date('2026-12-06T12:00:00Z');

function makeSpendFakeSql() {
  const rows = [];
  const sql = (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO usage_events/i.test(text)) {
      const usd = values[11];
      rows.push({
        day: T0.toISOString().slice(0, 10), surface: 'api', key_owner: 'gatetest',
        events: 1, modules_run: 0, findings_total: 0, findings_blocking: 0,
        ai_calls: 1, tokens_in: 0, tokens_out: 0, usd_estimated: Number(usd) || 0,
      });
      return Promise.resolve([{ id: rows.length }]);
    }
    if (/^SELECT/i.test(text) && /FROM usage_events/i.test(text)) {
      return Promise.resolve([...rows]);
    }
    return Promise.resolve([]);
  };
  sql.rows = rows;
  return sql;
}

describe('[GT-F.123] Atomic AI spend reservation (in-memory fallback control pairs)', () => {
  let savedBudget;
  beforeEach(() => {
    schemaLedger.at(1);
    savedBudget = process.env.GATETEST_DAILY_API_BUDGET_USD;
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
  });
  afterEach(() => {
    schemaLedger.reset();
    if (savedBudget === undefined) delete process.env.GATETEST_DAILY_API_BUDGET_USD;
    else process.env.GATETEST_DAILY_API_BUDGET_USD = savedBudget;
  });

  it('CONTROL PAIR: 2 concurrent calls competing for $10 headroom ($6 each) -> strictly 1 succeeds, 1 blocked; release & settle reclaim headroom', async () => {
    const sql = makeSpendFakeSql();
    const [r1, r2] = await Promise.all([
      guard.reserveSpend({ sql, route: '/api/chat', model: 'claude-sonnet-5', estimatedUsd: 6, now: T0 }),
      guard.reserveSpend({ sql, route: '/api/chat', model: 'claude-sonnet-5', estimatedUsd: 6, now: T0 }),
    ]);
    const allowed = [r1, r2].filter((r) => r.allowed);
    const blocked = [r1, r2].filter((r) => !r.allowed);
    assert.equal(allowed.length, 1);
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0].reason, 'daily-budget-reached');
    assert.equal(allowed[0].reserved, true);
    assert.equal(allowed[0].reservedMicros, 6_000_000);

    // Release on failure -> next $6 call immediately succeeds.
    const rel = await guard.releaseSpend({ sql, reservationId: allowed[0].reservationId, reason: 'upstream-503' });
    assert.equal(rel.released, true);
    assert.equal(rel.releasedMicros, 6_000_000);
    const afterRel = await guard.reserveSpend({ sql, route: '/api/chat', model: 'claude-sonnet-5', estimatedUsd: 6, now: T0 });
    assert.equal(afterRel.allowed, true);

    // Settle with lower actual cost ($1.50 vs $6.00 reserved) -> $4.50 reclaimed, so $8.00 fits ($1.50 + $8.00 <= $10).
    const settled = await guard.settleSpend({
      sql, reservationId: afterRel.reservationId, route: '/api/chat', model: 'claude-sonnet-5', actualUsd: 1.5, now: T0,
    });
    assert.equal(settled.settled, true);
    assert.equal(settled.releasedHeadroomMicros, 4_500_000);
    const nextFit = await guard.reserveSpend({ sql, route: '/api/chat', model: 'claude-sonnet-5', estimatedUsd: 8, now: T0 });
    assert.equal(nextFit.allowed, true);
    const overFit = await guard.reserveSpend({ sql, route: '/api/chat', model: 'claude-sonnet-5', estimatedUsd: 1, now: T0 });
    assert.equal(overFit.allowed, false);
    assert.equal(overFit.reason, 'daily-budget-reached');
  });

  it('TTL expiry reclaims stale reservations; withReservedSpend settles on success and releases on error', async () => {
    const sql = makeSpendFakeSql();
    const first = await guard.reserveSpend({ sql, route: '/api/chat', estimatedUsd: 7, reservationTtlMs: 5000, now: T0 });
    assert.equal(first.allowed, true);
    const beforeExp = await guard.reserveSpend({ sql, route: '/api/chat', estimatedUsd: 5, reservationTtlMs: 5000, now: new Date(T0.getTime() + 4999) });
    assert.equal(beforeExp.allowed, false);
    const afterExp = await guard.reserveSpend({ sql, route: '/api/chat', estimatedUsd: 5, reservationTtlMs: 5000, now: new Date(T0.getTime() + 5000) });
    assert.equal(afterExp.allowed, true);
    await guard.releaseSpend({ sql, reservationId: afterExp.reservationId });

    // withReservedSpend releases on throw, then next call succeeds and settles.
    await assert.rejects(
      guard.withReservedSpend({ sql, route: '/api/chat', estimatedUsd: 8, now: T0 }, async () => { throw new Error('boom'); }),
      /boom/,
    );
    const ok = await guard.withReservedSpend(
      { sql, route: '/api/chat', estimatedUsd: 8, now: T0, extractUsage: () => ({ actualUsd: 2 }) },
      async () => ({ text: 'ok' }),
    );
    assert.equal(ok.allowed, true);
    assert.equal(ok.settlement.settled, true);
    assert.equal(ok.settlement.actualMicros, 2_000_000);
  });

  it('FAIL-CLOSED: behind/unreadable schema -> ledger-unavailable; invalid estimate / ceiling fail closed; BYOK/paid bypass', async () => {
    const sql = makeSpendFakeSql();
    schemaLedger.at(0);
    const behind = await guard.reserveSpend({ sql, route: '/api/chat', estimatedUsd: 1, now: T0 });
    assert.equal(behind.allowed, false);
    assert.equal(behind.reason, 'ledger-unavailable');

    schemaLedger.at(1);
    const badEst = await guard.reserveSpend({ sql, route: '/api/chat', estimatedUsd: -2, now: T0 });
    assert.equal(badEst.allowed, false);
    assert.equal(badEst.reason, 'invalid-estimate');

    const byok = await guard.reserveSpend({ sql, route: '/api/chat', estimatedUsd: 99, isCustomerKey: true, now: T0 });
    assert.equal(byok.allowed, true);
    assert.equal(byok.reserved, false);
    assert.equal(byok.reason, 'byok');

    const paid = await guard.withPaidRun(true, () => guard.reserveSpend({ sql, route: '/api/chat', estimatedUsd: 99, now: T0 }));
    assert.equal(paid.allowed, true);
    assert.equal(paid.reserved, false);
    assert.equal(paid.reason, 'paid-run');

    // Staggered-timestamp memory fallback: Call B at T0+5ms blocks Call A at T0.
    const staggerSql = makeSpendFakeSql();
    const memB = await guard.reserveSpend({
      sql: staggerSql, route: '/api/chat', estimatedUsd: 6, requestId: 'mem-b', now: new Date(T0.getTime() + 5),
    });
    assert.equal(memB.allowed, true);
    const memA = await guard.reserveSpend({
      sql: staggerSql, route: '/api/chat', estimatedUsd: 6, requestId: 'mem-a', now: T0,
    });
    assert.equal(memA.allowed, false);
    assert.equal(memA.reason, 'daily-budget-reached');
  });
});

describe('[GT-4.6] Compute metering in usage-ledger (unit control pairs)', () => {
  beforeEach(() => schemaLedger.at(15));
  afterEach(() => schemaLedger.reset());

  it('CONTROL PAIR: durationMs + assignedSize derives canonical computeUnits; omitted fields remain null/unmeasured (never fake 0)', () => {
    const metered = Ledger.normalizeUsageEvent({
      accountKey: 'em:cust1', surface: 'push', scanId: 'scan-42', durationMs: 12500, assignedSize: 'large',
    });
    const canonical = buildComputeUsageEvent({
      scanId: 'scan-42', tenantId: 'em:cust1', tier: 'large', durationMs: 12500, cpuMs: 0, peakRssMb: 0, exitStatus: 'PASSED',
    });
    assert.equal(metered.duration_ms, 12500);
    assert.equal(metered.assigned_size, 'large');
    assert.equal(metered.compute_units, canonical.event.compute_units);
    assert.equal(metered.compute_units, 50);

    // Negative control: omitted compute fields stay null/unmeasured rather than faking zero.
    const legacy = Ledger.normalizeUsageEvent({ accountKey: 'em:cust1', surface: 'push' });
    assert.equal(legacy.duration_ms, null);
    assert.equal(legacy.assigned_size, null);
    assert.equal(legacy.compute_units, null);

    // Partial metadata (duration only) also keeps compute_units null.
    const partial = Ledger.normalizeUsageEvent({ accountKey: 'em:cust1', surface: 'push', durationMs: 5000 });
    assert.equal(partial.duration_ms, 5000);
    assert.equal(partial.assigned_size, null);
    assert.equal(partial.compute_units, null);

    // Long scanId (>80 chars) slices to 80 chars matching usage-ledger parity.
    const longScan = Ledger.normalizeUsageEvent({
      accountKey: 'em:cust1', surface: 'push', scanId: 's'.repeat(150), durationMs: 2000, assignedSize: 'small',
    });
    assert.equal(longScan.scan_id.length, 80);
    assert.equal(longScan.compute_units, 2);

    // Invalid size tier or negative duration fails closed.
    assert.throws(() => Ledger.normalizeUsageEvent({ accountKey: 'em:cust1', surface: 'push', assignedSize: 'xxl', durationMs: 1000 }), RangeError);
    assert.throws(() => Ledger.normalizeUsageEvent({ accountKey: 'em:cust1', surface: 'push', assignedSize: 'small', durationMs: -1 }), RangeError);

    // Aggregation distinguishes measured vs unmeasured honestly.
    const aggUnmeasured = Ledger.aggregateUsageRows([{ occurred_at: T0.toISOString(), surface: 'push', key_owner: 'gatetest' }]);
    assert.equal(aggUnmeasured.totals.computeUnits, null);
    assert.equal(aggUnmeasured.totals.computeDurationMs, null);
    assert.equal(aggUnmeasured.totals.computeStatus, 'unmeasured');

    const aggMeasured = Ledger.aggregateUsageRows([metered]);
    assert.equal(aggMeasured.totals.computeUnits, 50);
    assert.equal(aggMeasured.totals.computeDurationMs, 12500);
    assert.equal(aggMeasured.totals.computeStatus, 'measured');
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
    });
  });

pgSuite('[GT-F.123][GT-F.122][GT-4.6] Real PostgreSQL end-to-end verification', () => {
  let sql;
  let savedBudget;

  before(async () => {
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS_DIR)).status, 'applied');
    schemaGate.useAdapterForTests(fromUrl(pg.url));
    sql = createSql(pg.url);
  });
  beforeEach(() => {
    savedBudget = process.env.GATETEST_DAILY_API_BUDGET_USD;
  });
  afterEach(() => {
    if (savedBudget === undefined) delete process.env.GATETEST_DAILY_API_BUDGET_USD;
    else process.env.GATETEST_DAILY_API_BUDGET_USD = savedBudget;
  });
  after(async () => {
    schemaGate.useAdapterForTests(null);
    await closePools();
    pg.stop();
  });

  it('[GT-F.123] 5 parallel Postgres reservations of $2.50 against $10.00 ceiling -> strictly 4 succeed, 1 blocked; release & settle reclaim', async () => {
    await sql`DELETE FROM usage_events`;
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const outcomes = await Promise.all(
      Array.from({ length: 5 }, (_, i) => guard.reserveSpend({
        sql, route: '/api/chat', model: 'claude-sonnet-5', estimatedUsd: 2.5, requestId: `pg-race-${i}`, now: T0,
      })),
    );
    const allowed = outcomes.filter((r) => r.allowed);
    const blocked = outcomes.filter((r) => !r.allowed);
    assert.equal(allowed.length, 4, 'strictly N-1 (4) concurrent reservations proceed under $10 cap');
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0].reason, 'daily-budget-reached');
    assert.equal(allowed[0].mode, 'postgres');

    // Release one -> $2.50 headroom opens immediately.
    const rel = await guard.releaseSpend({ sql, reservationId: allowed[0].reservationId });
    assert.equal(rel.released, true);
    const retry = await guard.reserveSpend({ sql, route: '/api/chat', estimatedUsd: 2.5, requestId: 'pg-after-rel', now: T0 });
    assert.equal(retry.allowed, true);

    // Settle one $2.50 reservation at $0.50 actual (omitting route/model preserves prior values) -> $2.00 headroom reclaimed.
    const settled = await guard.settleSpend({
      sql, reservationId: allowed[1].reservationId, actualUsd: 0.5, now: T0,
    });
    assert.equal(settled.settled, true);
    assert.equal(settled.reservedMicros, 2_500_000);
    assert.equal(settled.actualMicros, 500_000);
    assert.equal(settled.releasedHeadroomMicros, 2_000_000);
    const settledRow = (await sql`SELECT suite, model_tier, tier FROM usage_events WHERE id = ${settled.id}`)[0];
    assert.equal(settledRow.suite, '/api/chat');
    assert.equal(settledRow.model_tier, Ledger.modelTierFor('claude-sonnet-5'));
    assert.equal(settledRow.tier, null);

    // Retrying a settled requestId is rejected as already settled (never misreported as active).
    const retrySettled = await guard.reserveSpend({
      sql, route: '/api/chat', estimatedUsd: 0.5, requestId: allowed[1].reservationId, now: T0,
    });
    assert.equal(retrySettled.allowed, false);
    assert.equal(retrySettled.reason, 'reservation-already-settled');

    const reclaimed = await guard.reserveSpend({ sql, route: '/api/chat', estimatedUsd: 2, requestId: 'pg-reclaimed', now: T0 });
    assert.equal(reclaimed.allowed, true);
    const blockedAfter = await guard.reserveSpend({ sql, route: '/api/chat', estimatedUsd: 0.5, requestId: 'pg-over', now: T0 });
    assert.equal(blockedAfter.allowed, false);
  });

  it('[GT-F.123] staggered timestamps (T0+5ms vs T0), per-reservation TTL isolation, and late settle after expiry', async () => {
    await sql`DELETE FROM usage_events`;
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const tPlus5 = new Date(T0.getTime() + 5);
    const callB = await guard.reserveSpend({
      sql, route: '/api/chat', estimatedUsd: 6, requestId: 'pg-stagger-b', reservationTtlMs: 60_000, now: tPlus5,
    });
    assert.equal(callB.allowed, true);
    // Call A with earlier timestamp T0 MUST see Call B's committed T0+5ms reservation.
    const callA = await guard.reserveSpend({
      sql, route: '/api/chat', estimatedUsd: 6, requestId: 'pg-stagger-a', reservationTtlMs: 60_000, now: T0,
    });
    assert.equal(callA.allowed, false);
    assert.equal(callA.reason, 'daily-budget-reached');

    // A short-TTL caller at T0+5000ms must NOT purge Call B's 60s reservation.
    const shortCaller = await guard.reserveSpend({
      sql, route: '/api/chat', estimatedUsd: 6, requestId: 'pg-short-ttl',
      reservationTtlMs: 1_000, now: new Date(T0.getTime() + 5_000),
    });
    assert.equal(shortCaller.allowed, false);
    assert.equal(shortCaller.reason, 'daily-budget-reached');

    // Slow AI call finishing AFTER its own 1s TTL was purged still books actual spend (never dropped).
    await sql`DELETE FROM usage_events`;
    const slowRes = await guard.reserveSpend({
      sql, route: '/api/chat', estimatedUsd: 4, requestId: 'pg-slow-call', reservationTtlMs: 1_000, now: T0,
    });
    assert.equal(slowRes.allowed, true);
    // Another call at T0+2000ms expires pg-slow-call's reservation row.
    const nextRes = await guard.reserveSpend({
      sql, route: '/api/chat', estimatedUsd: 4, requestId: 'pg-after-slow', reservationTtlMs: 60_000, now: new Date(T0.getTime() + 2_000),
    });
    assert.equal(nextRes.allowed, true);
    const lateSettle = await guard.settleSpend({
      sql, reservationId: slowRes.reservationId, route: '/api/chat', actualUsd: 1.25, now: new Date(T0.getTime() + 2_500),
    });
    assert.equal(lateSettle.settled, true);
    assert.equal(lateSettle.settledAfterExpiry, true);
    assert.equal(lateSettle.actualMicros, 1_250_000);
    // Double-settle after late settlement is rejected idempotently.
    const dupLate = await guard.settleSpend({
      sql, reservationId: slowRes.reservationId, route: '/api/chat', actualUsd: 1.25, now: new Date(T0.getTime() + 2_600),
    });
    assert.equal(dupLate.settled, false);
    assert.equal(dupLate.reason, 'already-settled');
  });

  it('[GT-F.122] Tenant A (5 jobs) vs Tenant B (2 jobs) -> concurrent per-owner cap + sequential round-robin interleaving, plus 50-vs-1', async () => {
    const reset = async (n) => {
      await sql`DELETE FROM scan_slots`;
      await sql`DELETE FROM scan_queue`;
      await queueStore.ensureScanSlots(sql, { concurrency: n });
    };
    let seq = 0;
    const add = async (repo, ageSec) => {
      seq += 1;
      await queueStore.enqueueScan({
        eventId: `rr-${seq}`, repository: repo, sha: String(seq).padStart(40, '0'),
        ref: `refs/heads/b${seq}`, host: 'github', sql,
      });
      await sql`UPDATE scan_queue SET next_run_at = NOW() - make_interval(secs => ${ageSec}) WHERE event_id = ${`rr-${seq}`}`;
    };

    // Control 1: Sequential round-robin across completions (A: 5 older jobs, B: 2 newer jobs -> A, B, A, B, A, A, A).
    await reset(1);
    for (let i = 0; i < 5; i += 1) await add('tenant-a/repo', 600 - i);
    for (let i = 0; i < 2; i += 1) await add('tenant-b/repo', 60 - i);
    const seqOwners = [];
    for (let i = 0; i < 7; i += 1) {
      const { job } = await queueStore.claimNextJobOutcome(sql, { concurrency: 1 });
      assert.ok(job);
      seqOwners.push(queueStore.extractOwner(job));
      await queueStore.markDone(job.id, { status: 'complete' }, sql, { claim: queueStore.claimOf(job) });
    }
    assert.deepEqual(seqOwners, ['tenant-a', 'tenant-b', 'tenant-a', 'tenant-b', 'tenant-a', 'tenant-a', 'tenant-a']);

    // Control 2: Concurrent per-owner cap (perOwnerCap: 2 on 4 slots -> A, B, A, B) + invalid perOwnerCap rejected.
    await reset(4);
    for (let i = 0; i < 5; i += 1) await add('tenant-a/repo', 600 - i);
    for (let i = 0; i < 2; i += 1) await add('tenant-b/repo', 60 - i);
    const concOwners = [];
    for (let i = 0; i < 4; i += 1) {
      const { job } = await queueStore.claimNextJobOutcome(sql, { concurrency: 4, perOwnerCap: 2 });
      concOwners.push(queueStore.extractOwner(job));
    }
    assert.deepEqual(concOwners, ['tenant-a', 'tenant-b', 'tenant-a', 'tenant-b']);
    await assert.rejects(() => queueStore.claimNextJobOutcome(sql, { concurrency: 4, perOwnerCap: 0 }), RangeError);

    // Control 3: 50 jobs from owner A + 1 from owner B -> B claimed within first 2 claims.
    await reset(2);
    for (let i = 0; i < 50; i += 1) await add('owner-a/app', 1000 - i);
    await add('owner-b/app', 5);
    const first = (await queueStore.claimNextJobOutcome(sql, { concurrency: 2 })).job;
    const second = (await queueStore.claimNextJobOutcome(sql, { concurrency: 2 })).job;
    assert.deepEqual([queueStore.extractOwner(first), queueStore.extractOwner(second)], ['owner-a', 'owner-b']);
  });

  it('[GT-4.6] Real Postgres usage_events persists duration_ms, assigned_size, compute_units and keeps unmetered rows NULL', async () => {
    await sql`DELETE FROM usage_events`;
    const from = new Date('2026-12-06T00:00:00Z');
    const to = new Date('2026-12-06T23:59:59Z');
    await Ledger.recordUsage(sql, { accountKey: 'em:metered', surface: 'push', scanId: 's1', durationMs: 10000, assignedSize: 'medium', occurredAt: T0 });
    await Ledger.recordUsage(sql, { accountKey: 'em:metered', surface: 'push', scanId: 's2', durationMs: 5000, assignedSize: 'large', occurredAt: T0 });
    await Ledger.recordUsage(sql, { accountKey: 'em:metered', surface: 'web', scanId: 's3', occurredAt: T0 });
    await Ledger.recordUsage(sql, { accountKey: 'em:unmetered', surface: 'web', scanId: 's4', occurredAt: T0 });

    const meteredSum = await Ledger.summarizeUsage(sql, 'em:metered', { from, to });
    assert.equal(meteredSum.totals.computeUnits, 40);
    assert.equal(meteredSum.totals.computeDurationMs, 15000);
    assert.equal(meteredSum.totals.computeMeasuredEvents, 2);
    assert.equal(meteredSum.totals.computeStatus, 'partial');

    const listed = await Ledger.listUsage(sql, 'em:metered', { from, to });
    const byScan = Object.fromEntries(listed.events.map((e) => [e.scanId, e]));
    assert.deepEqual([byScan.s1.durationMs, byScan.s1.assignedSize, byScan.s1.computeUnits], [10000, 'medium', 20]);
    assert.deepEqual([byScan.s2.durationMs, byScan.s2.assignedSize, byScan.s2.computeUnits], [5000, 'large', 20]);
    assert.deepEqual([byScan.s3.durationMs, byScan.s3.assignedSize, byScan.s3.computeUnits], [null, null, null]);

    // Negative control: customer with only unmetered scans gets null/unmeasured, never fake 0.
    const unSum = await Ledger.summarizeUsage(sql, 'em:unmetered', { from, to });
    assert.equal(unSum.totals.computeUnits, null);
    assert.equal(unSum.totals.computeDurationMs, null);
    assert.equal(unSum.totals.computeMeasuredEvents, 0);
    assert.equal(unSum.totals.computeStatus, 'unmeasured');
  });
});
