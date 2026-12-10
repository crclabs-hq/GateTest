'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { measureScan, withScanMeter } = require('../website/app/lib/scan-worker-meter');
const Ledger = require('../website/app/lib/usage-ledger');
const schemaLedger = require('./helpers/schema-ledger');

const SCANS = [
  { scanId: 'a1', accountKey: 'em:alice', durationMs: 12000, fileCount: 100, totalBytes: 1e6 },   // small
  { scanId: 'a2', accountKey: 'em:alice', durationMs: 8000, fileCount: 3000, totalBytes: 5e7 },   // medium
  { scanId: 'b1', accountKey: 'em:bob', durationMs: 4000, fileCount: 10000, totalBytes: 2e8 },    // large
];

describe('[GT-4.6] scan-worker-meter', () => {
  it('measures wall clock and assigned size', () => {
    const m = measureScan({ startedAtMs: 1000, finishedAtMs: 13000, fileCount: 100, totalBytes: 1e6 });
    assert.equal(m.state, 'measured');
    assert.deepEqual(m.fields, { durationMs: 12000, assignedSize: 'small' });
  });

  it('CONTROL: missing size input is partial (duration only), never a guessed size', () => {
    const m = measureScan({ startedAtMs: 0, finishedAtMs: 500 });
    assert.equal(m.state, 'partial');
    assert.deepEqual(m.fields, { durationMs: 500 });
    assert.match(m.reason, /not measured/);
  });

  it('CONTROL: unusable clock is NOT CHECKED with no fields (stored NULL, not 0)', () => {
    for (const bad of [null, {}, { startedAtMs: 5, finishedAtMs: 1 }, { startedAtMs: NaN, finishedAtMs: 1 }]) {
      const m = measureScan(bad);
      assert.equal(m.state, 'not_checked');
      assert.deepEqual(m.fields, {});
      assert.ok(m.reason);
    }
  });

  it('withScanMeter never overrides an explicit event value', () => {
    const { event } = withScanMeter({ durationMs: 9 }, { startedAtMs: 0, finishedAtMs: 100, fileCount: 1, totalBytes: 1 });
    assert.equal(event.durationMs, 9);
    assert.equal(event.assignedSize, 'small');
  });
});

function fakeLedgerSql(store) {
  const sql = (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO usage_events/i.test(text)) {
      store.push({ values });
      return Promise.resolve([{ id: store.length }]);
    }
    return Promise.resolve([]);
  };
  return sql;
}

describe('[GT-4.6] a customer\'s usage sums to their scans', () => {
  it('per-account compute units and duration equal the sum over each scan; accounts do not leak', () => {
    const rows = [];
    for (const s of SCANS) {
      const { event } = withScanMeter(
        { accountKey: s.accountKey, surface: 'push', scanId: s.scanId },
        { startedAtMs: 0, finishedAtMs: s.durationMs, fileCount: s.fileCount, totalBytes: s.totalBytes },
      );
      const n = Ledger.normalizeUsageEvent({ ...event, occurredAt: new Date('2026-12-06T12:00:00Z') });
      rows.push({ ...n, day: '2026-12-06', events: 1, key_owner: n.key_owner || 'gatetest' });
    }
    const window = { from: new Date('2026-12-06T00:00:00Z'), to: new Date('2026-12-06T23:59:59Z') };
    const weights = { small: 1, medium: 2, large: 4 };
    for (const acct of ['em:alice', 'em:bob']) {
      const mine = rows.filter((r) => r.account_key === acct);
      const agg = Ledger.aggregateUsageRows(mine, window);
      const expectUnits = mine.reduce((t, r) => t + (r.duration_ms / 1000) * weights[r.assigned_size], 0);
      assert.equal(agg.totals.computeDurationMs, mine.reduce((t, r) => t + r.duration_ms, 0));
      assert.ok(Math.abs(agg.totals.computeUnits - expectUnits) < 1e-3, `${acct} units ${agg.totals.computeUnits} vs ${expectUnits}`);
      assert.equal(agg.totals.computeMeasuredEvents, mine.length);
      assert.equal(agg.totals.computeStatus, 'measured');
    }
    // alice 12s*1 + 8s*2 = 28 ; bob 4s*4 = 16
    assert.equal(Ledger.aggregateUsageRows(rows.filter((r) => r.account_key === 'em:alice'), window).totals.computeUnits, 28);
    assert.equal(Ledger.aggregateUsageRows(rows.filter((r) => r.account_key === 'em:bob'), window).totals.computeUnits, 16);
  });

  it('CONTROL: an unmetered scan keeps the account partial and adds no units', () => {
    const rows = [
      Ledger.normalizeUsageEvent({ accountKey: 'em:c', surface: 'push', scanId: 'x1', durationMs: 1000, assignedSize: 'small' }),
      Ledger.normalizeUsageEvent({ accountKey: 'em:c', surface: 'push', scanId: 'x2' }),
    ].map((n) => ({ ...n, day: '2026-12-06', events: 1, key_owner: 'gatetest' }));
    const agg = Ledger.aggregateUsageRows(rows, { from: new Date('2026-12-06T00:00:00Z'), to: new Date('2026-12-06T23:59:59Z') });
    assert.equal(agg.totals.computeUnits, 1);
    assert.equal(agg.totals.computeStatus, 'partial');
  });

  it('NOT CHECKED when the ledger schema is unreadable: a metered write throws, never silently drops', async () => {
    schemaLedger.reset();
    const store = [];
    await assert.rejects(
      () => Ledger.recordUsage(fakeLedgerSql(store), { accountKey: 'em:z', surface: 'push', durationMs: 1000, assignedSize: 'small' }),
      (err) => err && /schema|not.?checked/i.test(String(err.code || '') + String(err.message)),
    );
    assert.equal(store.length, 0);
  });
});
