'use strict';
/**
 * First-party flywheel feed (ADR-012): an estate repo's hosted scan records
 * per-rule counts; a repo outside the registry records nothing. The record is
 * run through the telemetry route's own sanitizer, so rule ids and counts are
 * all that can reach the store. The worker wiring is pinned by a real tick.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { makeEstateFeed, buildEstateRecord } = require('../website/app/lib/estate-flywheel');
const { sanitizeRecord } = require('../website/app/lib/scan-telemetry-sanitize');

const SCAN = {
  status: 'complete',
  totalIssues: 3,
  duration: 1200,
  modules: [{ name: 'secrets', status: 'failed', issues: 2 }, { name: 'lint', status: 'passed', issues: 0 }],
  engineMeta: { gateStatus: 'BLOCKED' },
  findings: [
    { id: 'secrets:secrets:commented-fallback:src/cfg.js:4', module: 'secrets', file: 'src/cfg.js' },
    { id: 'secrets:secrets:commented-fallback:src/other.js:9', module: 'secrets', file: 'src/other.js' },
    { id: 'lint:lint:markdown:src/a.js:1', module: 'lint', file: 'src/a.js' },
    { id: 'lint:has space in rule', module: 'lint', file: '' },
  ],
};

describe('estate flywheel feed', () => {
  it('records fired counts per rule id for an estate repo', async () => {
    const seen = [];
    const feed = makeEstateFeed({ recordBatch: async (r) => { seen.push(...r); return { ok: true }; } });
    const out = await feed({ repository: 'ccantynz/tallrig', host: 'gluecron', scanResult: SCAN, suite: 'deterministic' });
    assert.equal(out.state, 'recorded');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].source, 'estate');
    assert.deepEqual(seen[0].rules.map((r) => [r.id, r.fired, r.silenced]), [['lint:markdown', 1, 0], ['secrets:commented-fallback', 2, 0]]);
  });
  it('NEGATIVE: a repository outside the registry records nothing', async () => {
    let called = 0;
    const feed = makeEstateFeed({ recordBatch: async () => { called += 1; return { ok: true }; } });
    for (const repository of ['customer/app', 'ccantynz/not-listed']) {
      const out = await feed({ repository, host: 'gluecron', scanResult: SCAN });
      assert.equal(out.state, 'not_estate');
    }
    assert.equal((await feed({ repository: 'ccantynz/tallrig', host: 'github', scanResult: SCAN })).state, 'not_estate');
    assert.equal(called, 0);
  });
  it('says not_checked, never recorded, for a failed scan or a refusing store', async () => {
    const feed = makeEstateFeed({ recordBatch: async () => ({ ok: false, reason: 'persistence-unavailable' }) });
    assert.deepEqual(await feed({ repository: 'ccantynz/tallrig', scanResult: SCAN }), { state: 'not_checked', reason: 'persistence-unavailable' });
    assert.equal((await feed({ repository: 'ccantynz/tallrig', scanResult: { status: 'failed' } })).state, 'not_checked');
    const throwing = makeEstateFeed({ recordBatch: async () => { throw new Error('db'); } });
    assert.equal((await throwing({ repository: 'ccantynz/tallrig', scanResult: SCAN })).state, 'not_checked');
  });
  it('the record carries no path, finding text or repository name and passes the route sanitizer', () => {
    const rec = buildEstateRecord({ scanResult: SCAN, suite: 'deterministic' });
    const json = JSON.stringify(rec);
    assert.doesNotMatch(json, /src\/|cfg\.js|tallrig|space in rule/);
    assert.equal(sanitizeRecord(rec).ok, true);
  });
  it('the worker feeds an estate scan and leaves a customer scan alone (real runWorkerTick)', async () => {
    const { runWorkerTick } = require('../website/app/lib/scan-worker');
    const seen = [];
    const feed = makeEstateFeed({ recordBatch: async (r) => { seen.push(...r); return { ok: true }; } });
    async function tick(repository) {
      const job = { id: 1, event_id: `e-${repository}`, repository, sha: 'a'.repeat(40), host: 'gluecron', attempts: 1 };
      const queueStore = {
        reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
        claimNextJob: async () => job,
        markDone: async () => ({}),
        heartbeat: async () => {},
      };
      return runWorkerTick({ sql: Object.assign(async () => [], {}), queueStore, runScan: async () => SCAN, sendCallback: async () => {}, recordEstateTelemetry: feed });
    }
    const a = await tick('ccantynz/tallrig');
    assert.equal(a.ok, true);
    assert.equal(seen.length, 1);
    const b = await tick('customer/app');
    assert.equal(b.ok, true);
    assert.equal(seen.length, 1, 'a customer scan must not be fed');
  });
});
