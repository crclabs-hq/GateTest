'use strict';

// GT-4.6 - the hosted worker path itself writes duration + assigned size.
// Drives runWorkerTick (api-host and push-surface) with doubles and asserts
// the event handed to the usage ledger, then that per-customer sums over the
// real ledger normaliser equal the sum of their scans.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const lib = path.resolve(__dirname, '..', 'website', 'app', 'lib');
const { runWorkerTick } = require(path.join(lib, 'scan-worker.js'));
const Ledger = require(path.join(lib, 'usage-ledger.js'));
const { meterInputFromScan } = require(path.join(lib, 'scan-worker-meter.js'));

const SQL = () => [];

function queueStore(job) {
  return {
    reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
    claimNextJob: async () => job,
    markDone: async () => ({ updated: true, stale: false }),
    markFailed: async () => ({ updated: true, stale: false }),
    markNotChecked: async () => ({ updated: true, stale: false }),
  };
}

function usageStore() {
  const events = [];
  return {
    events,
    resolveAccountKey: (ids = {}) => `k:${ids.apiKeyId || ids.email || ids.org || ids.fallback || 'unknown'}`,
    aiTotalsFromModules: () => ({ aiCalls: 0, tokensIn: 0, tokensOut: 0, usd: 0 }),
    countBlockingFindings: () => 0,
    recordUsage: async (_sql, event) => { events.push(event); return { id: events.length }; },
  };
}

const result = (extra = {}) => ({
  status: 'complete', modules: [{ name: 'lint', status: 'passed', checks: 1, issues: 0, duration: 1 }],
  totalModules: 1, completedModules: 1, totalIssues: 0, totalFixed: 0, duration: 50, ...extra,
});

const apiJob = { id: 1, event_id: 'e1', host: 'api', triggered_by: 'api_key:alice', attempts: 1, metadata: { url: 'https://github.com/alice/webapp' } };
const pushJob = { id: 2, event_id: 'e2', host: 'gluecron', repository: 'bob/svc', sha: 'b'.repeat(40), ref: 'refs/heads/main', attempts: 1 };

async function tick(job, runScan) {
  const us = usageStore();
  const r = await runWorkerTick({ sql: SQL, queueStore: queueStore(job), runScan, sendCallback: async () => {}, usageStore: us, env: {} });
  assert.equal(r.ok, true);
  return us.events;
}

describe('[GT-4.6] worker path writes the compute meter fields', () => {
  for (const [name, job] of [['api-host', apiJob], ['push-surface', pushJob]]) {
    it(`${name}: usage event carries wall-clock durationMs and assignedSize`, async () => {
      const events = await tick(job, async () => result({ duration: 1234, filesAnalysed: 100, bytesAnalysed: 1e6 }));
      assert.equal(events.length, 1);
      assert.equal(events[0].durationMs, 1234);
      assert.equal(events[0].assignedSize, 'small');
    });

    it(`${name} CONTROL: no size inputs -> duration only, never a guessed size`, async () => {
      const events = await tick(job, async () => result({ duration: 77 }));
      assert.equal(events.length, 1);
      assert.equal(events[0].durationMs, 77);
      assert.equal(events[0].assignedSize, undefined);
    });
  }

  it('CONTROL: an unusable clock is NOT CHECKED - no fields, so the ledger stores NULL', async () => {
    const events = await tick(apiJob, async () => result({ duration: undefined, filesAnalysed: 100, bytesAnalysed: 1e6 }));
    assert.equal(events[0].durationMs, undefined);
    assert.equal(events[0].assignedSize, undefined);
  });

  it('meterInputFromScan ignores non-numeric size fields', () => {
    const i = meterInputFromScan({ duration: 5, filesAnalysed: '9', bytesAnalysed: NaN });
    assert.equal(i.fileCount, undefined);
    assert.equal(i.totalBytes, undefined);
  });

  it('per-customer ledger sums equal the sum of their scans (worker-produced events)', async () => {
    const sizes = [[100, 1e6], [3000, 5e7], [10000, 2e8]];
    const rows = [];
    for (const [i, [files, bytes]] of sizes.entries()) {
      const [ev] = await tick(apiJob, async () => result({ duration: 1000 * (i + 1), filesAnalysed: files, bytesAnalysed: bytes }));
      const n = Ledger.normalizeUsageEvent({ ...ev, occurredAt: new Date('2026-12-06T12:00:00Z') });
      rows.push({ ...n, day: '2026-12-06', events: 1, key_owner: n.key_owner || 'gatetest' });
    }
    const agg = Ledger.aggregateUsageRows(rows, { from: new Date('2026-12-06T00:00:00Z'), to: new Date('2026-12-06T23:59:59Z') });
    const w = { small: 1, medium: 2, large: 4 };
    assert.deepEqual(rows.map((r) => r.assigned_size), ['small', 'medium', 'large']);
    assert.equal(agg.totals.computeDurationMs, rows.reduce((t, r) => t + r.duration_ms, 0));
    const expect = rows.reduce((t, r) => t + (r.duration_ms / 1000) * w[r.assigned_size], 0);
    assert.ok(Math.abs(agg.totals.computeUnits - expect) < 1e-3);
  });
});
