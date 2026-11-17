'use strict';
// A newer head supersedes an older queued one (the SQL itself is proven on a real
// PostgreSQL in tests/heavy/scan-queue-real-postgres.test.js). Here: the worker tells
// the host the old head was NOT scanned, as an error verdict and never a pass, once.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { runWorkerTick } = require('../website/app/lib/scan-worker.js');

const sql = async () => [];
const idleStore = (rows) => ({
  reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
  claimSupersededNotices: async () => rows,
  claimNextJobOutcome: async () => ({ job: null }),
  claimNextJob: async () => null,
  getQueueDepth: async () => 0,
});
const row = (o) => ({ id: 1, event_id: 'e1', repository: 'o/r', sha: 'a'.repeat(40), ref: 'refs/heads/b', pull_request_number: 7, host: 'github', metadata: {}, superseded_by: 'b'.repeat(40), ...o });
const tick = (queueStore, sendCallback) => runWorkerTick({ sql, queueStore, runScan: async () => ({}), sendCallback });

describe('superseded heads are reported honestly', () => {
  it('fires: one callback per superseded row, a failed (never passed) verdict naming the newer sha', async () => {
    const calls = [];
    await tick(idleStore([row({}), row({ id: 2, host: 'gluecron', pull_request_number: null })]), async (a) => { calls.push(a); });
    assert.equal(calls.length, 2);
    for (const c of calls) {
      assert.equal(c.scanResult.status, 'failed');
      assert.match(c.scanResult.error, /superseded by bbbbbbb/);
      assert.equal(c.scanResult.totalIssues, 0);
    }
    assert.deepEqual(calls.map((c) => c.host), ['github', 'gluecron']);
  });

  it('quiet: no superseded rows, a store without the function, and an api-host row send nothing', async () => {
    const calls = [];
    const send = async (a) => { calls.push(a); };
    await tick(idleStore([]), send);
    const bare = idleStore([row({})]);
    delete bare.claimSupersededNotices;
    await tick(bare, send);
    await tick(idleStore([row({ host: 'api' })]), send);
    assert.equal(calls.length, 0);
  });
});
