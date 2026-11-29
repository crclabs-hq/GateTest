'use strict';
// Scan runtime is one definition: only a finished attempt that actually ran has a runtime.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { scanRuntimeMs, withRunMs } = require('../website/app/lib/scan-runtime');
const ledger = require('./helpers/schema-ledger');
const store = require('../website/app/lib/scan-queue-store');

const T = (s) => new Date(Date.UTC(2026, 10, 30, 12, 0, s)).toISOString();

describe('scanRuntimeMs', () => {
  it('normal done row: completed_at - started_at, unchanged', () => {
    assert.strictEqual(scanRuntimeMs({ status: 'done', started_at: T(0), completed_at: T(42), metadata: {} }), 42000);
  });

  it('retried row: started_at is the last claim, so only the last attempt counts', () => {
    // created at T(0), first claim T(5) died, requeued with backoff, re-claimed T(1100), done T(1130)
    const row = { status: 'done', attempts: 2, created_at: T(0), started_at: T(1100), completed_at: T(1130), metadata: null };
    assert.strictEqual(scanRuntimeMs(row), 30000);
  });

  it('superseded row that never ran (stale started_at from an earlier claim): null, never 0', () => {
    const row = { status: 'not_checked', started_at: T(5), completed_at: T(1140),
      metadata: { supersededBy: 'abc' }, result_json: { reason: 'superseded' } };
    assert.strictEqual(scanRuntimeMs(row), null);
    assert.strictEqual(scanRuntimeMs({ ...row, started_at: null }), null);
  });

  it('coalesced twin borrowed another run result: null (control: same row without the marker is measured)', () => {
    const base = { status: 'done', started_at: T(5), completed_at: T(900) };
    assert.strictEqual(scanRuntimeMs({ ...base, metadata: JSON.stringify({ coalescedFrom: 7 }) }), null);
    assert.strictEqual(scanRuntimeMs({ ...base, metadata: {} }), 895000);
  });

  it('requeued, running, dead and malformed rows have no runtime', () => {
    assert.strictEqual(scanRuntimeMs({ status: 'queued', started_at: T(0), completed_at: null }), null);
    assert.strictEqual(scanRuntimeMs({ status: 'running', started_at: T(0), completed_at: null }), null);
    assert.strictEqual(scanRuntimeMs({ status: 'dead', started_at: T(0), completed_at: T(600) }), null);
    assert.strictEqual(scanRuntimeMs({ status: 'done', started_at: T(10), completed_at: T(5) }), null);
    assert.strictEqual(scanRuntimeMs({ status: 'done', started_at: null, completed_at: T(5) }), null);
    assert.strictEqual(scanRuntimeMs(null), null);
    assert.strictEqual(withRunMs(null), null);
  });
});

describe('store readers carry run_ms', () => {
  it('getScanByEventId returns run_ms from the one definition', async () => {
    ledger.at(1);
    try {
      const row = { id: 1, status: 'done', started_at: T(0), completed_at: T(7), metadata: {} };
      const sql = async () => [row];
      const got = await store.getScanByEventId('e1', sql);
      assert.strictEqual(got.run_ms, 7000);
      const sup = await store.getScanById(1, async () => [{ ...row, status: 'not_checked' }]);
      assert.strictEqual(sup.run_ms, null);
    } finally {
      ledger.reset();
    }
  });
});
