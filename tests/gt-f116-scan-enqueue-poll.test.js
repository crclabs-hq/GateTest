'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { enqueueRequestScan, readRequestScan, isRequestEventId, REQUEST_SCAN_KINDS } = require('../website/app/lib/scan-enqueue-poll.js');
const real = require('../website/app/lib/scan-queue-store.js');

function fakeStore() {
  const rows = new Map();
  let n = 0;
  return {
    rows,
    publicStatusFor: real.publicStatusFor,
    async enqueueScan(a) {
      const id = ++n;
      rows.set(a.eventId, { id, event_id: a.eventId, host: a.host, triggered_by: a.triggeredBy, metadata: a.metadata, status: 'queued', result_json: null, last_error: null });
      return { duplicate: false, id };
    },
    async getScanByEventId(e) { return rows.get(e) || null; },
  };
}
const sql = async () => [{ n: 0 }];

describe('GT-F.116 enqueue-and-poll', () => {
  it('enqueues on the api host and answers queued without a result (no in-request scan)', async () => {
    const store = fakeStore();
    const r = await enqueueRequestScan({ kind: 'preview', repoUrl: 'https://github.com/o/r', requesterKey: 'ip1', sql, store });
    assert.equal(r.state, 'queued');
    assert.ok(isRequestEventId(r.eventId));
    assert.equal(store.rows.get(r.eventId).host, 'api');
    const p = await readRequestScan({ eventId: r.eventId, requesterKey: 'ip1', sql, store });
    assert.equal(p.state, 'queued');
    assert.equal(p.result, undefined);
  });

  it('control: a completed row returns its result, a failed row hides last_error', async () => {
    const store = fakeStore();
    const { eventId } = await enqueueRequestScan({ kind: 'playground', repoUrl: 'https://github.com/o/r', requesterKey: 'a', sql, store });
    const row = store.rows.get(eventId);
    row.status = 'running';
    assert.equal((await readRequestScan({ eventId, requesterKey: 'a', sql, store })).state, 'running');
    row.status = 'done'; row.result_json = { findings: [] };
    const done = await readRequestScan({ eventId, requesterKey: 'a', sql, store });
    assert.deepEqual([done.state, done.result], ['completed', { findings: [] }]);
    row.status = 'dead'; row.last_error = 'secret internal path /opt/x';
    const bad = await readRequestScan({ eventId, requesterKey: 'a', sql, store });
    assert.equal(bad.state, 'failed');
    assert.ok(!JSON.stringify(bad).includes('/opt/x'));
    row.status = 'done'; row.result_json = null;
    assert.equal((await readRequestScan({ eventId, requesterKey: 'a', sql, store })).state, 'not_checked');
  });

  it('a different requester, an unknown id and a non-request id all read not_found', async () => {
    const store = fakeStore();
    const { eventId } = await enqueueRequestScan({ kind: 'scan-run', repoUrl: 'https://github.com/o/r', requesterKey: 'a', sql, store });
    assert.equal((await readRequestScan({ eventId, requesterKey: 'b', sql, store })).state, 'not_found');
    assert.equal((await readRequestScan({ eventId: 'req:preview:' + '0'.repeat(32), requesterKey: 'a', sql, store })).state, 'not_found');
    assert.equal((await readRequestScan({ eventId: 'github:123', requesterKey: 'a', sql, store })).state, 'not_found');
  });

  it('refuses the Stripe webhook path, unknown kinds, bad input; passes quota as not_checked', async () => {
    const store = fakeStore();
    for (const kind of ['stripe-webhook', 'stripe', 'tick', undefined]) {
      assert.equal((await enqueueRequestScan({ kind, repoUrl: 'https://github.com/o/r', requesterKey: 'a', sql, store })).state, 'refused');
    }
    assert.equal((await enqueueRequestScan({ kind: 'preview', repoUrl: '', sql, store })).state, 'refused');
    assert.equal((await enqueueRequestScan({ kind: 'preview', repoUrl: 'https://github.com/o/r', tier: 'nuclear', requesterKey: 'a', sql, store })).state, 'refused');
    assert.equal((await enqueueRequestScan({ kind: 'preview', repoUrl: 'https://github.com/o/r', requesterKey: 'a', store })).state, 'refused');
    assert.equal(store.rows.size, 0);
    store.enqueueScan = async () => ({ duplicate: false, id: null, notChecked: true });
    assert.equal((await enqueueRequestScan({ kind: 'preview', repoUrl: 'https://github.com/o/r', requesterKey: 'a', sql, store })).state, 'not_checked');
    store.enqueueScan = async () => ({ duplicate: true, id: null });
    assert.equal((await enqueueRequestScan({ kind: 'preview', repoUrl: 'https://github.com/o/r', requesterKey: 'a', sql, store })).state, 'refused');
  });

  it('the module imports no scan engine and the kinds exclude Stripe', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', 'scan-enqueue-poll.js'), 'utf8');
    assert.ok(!/require\(['"]\.\/(scan-engine-dispatch|scan-executor|cli-engine-runner|engine-thread|scan-modules)/.test(src));
    assert.ok(!REQUEST_SCAN_KINDS.some((k) => /stripe/.test(k)));
  });

  it('the real store accepts the api host this module enqueues on', () => {
    assert.ok(real.KNOWN_HOSTS.includes('api'));
    assert.equal(real.publicStatusFor('dead'), 'failed');
  });
});
