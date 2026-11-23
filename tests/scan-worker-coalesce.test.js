'use strict';
// A finished scan answers its still-queued twins (store SQL is proven on a real PostgreSQL in
// tests/heavy/scan-queue-real-postgres.test.js). Here: what the worker does with the returned twins.
// Merjax writes a gate run, merge signal and audit row per callback and rate-limits per repo, so the
// group gets ONE callback, with the newest row's eventId (preferring a row that carries a base).

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const lib = (f) => require(path.resolve(__dirname, '..', 'website', 'app', 'lib', f));
const { runWorkerTick } = lib('scan-worker.js');

const SHA = 'a'.repeat(40);
const BASE = 'c'.repeat(40);
const idN = (n) => `${n}f8fad5b-d9cb-469f-a165-70867728950e`;
const twin = (id, n, over = {}) => ({ id, event_id: `q-${n}`, repository: 'o/r', sha: SHA, ref: 'refs/heads/main', base_sha: BASE, pull_request_number: null, host: 'gluecron', metadata: { eventId: idN(n) }, ...over });
const clean = { status: 'complete', modules: [{ name: 'm', status: 'passed' }], totalIssues: 0, engineMeta: { gateStatus: 'PASSED' } };
const job = (over = {}) => ({ id: 7, event_id: 'e', repository: 'o/r', sha: SHA, ref: 'refs/heads/main', base_sha: BASE, pull_request_number: null, attempts: 1, host: 'gluecron', metadata: { eventId: idN(1), supersedable: true }, ...over });

async function tick(j, twins, scanResult = clean) {
  const marks = [];
  const recorded = [];
  const vias = [];
  const queueStore = {
    reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
    claimNextJob: async () => j,
    markDone: async (...a) => { marks.push(a[3]); return { updated: true, stale: false, twins }; },
    markFailed: async () => ({ updated: true, stale: false }),
    markNotChecked: async () => ({ updated: true, stale: false }),
    recordCallbackDelivery: async (id, d) => { recorded.push([id, d.outcome]); },
    recordCallbackVia: async (id, via) => { vias.push([id, via]); },
  };
  const sent = [];
  const out = await runWorkerTick({ sql: () => [], queueStore, runScan: async () => scanResult, sendCallback: async (a) => { sent.push(a); return { delivery: 'delivered', status: 200 }; } });
  return { sent, marks, out, recorded, vias };
}

describe('worker answers coalesced twins with one callback', () => {
  it('fires: markDone asks to coalesce; N twins produce exactly ONE callback, carrying the newest eventId', async () => {
    const { sent, marks, out } = await tick(job(), [twin(20, 2), twin(40, 4), twin(30, 3)]);
    assert.strictEqual(marks[0].coalesce, true);
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].eventId, idN(4));
    assert.strictEqual(out.coalesced.callbackFor, 'twin');
  });

  it('the scanned row is chosen when it is the newest', async () => {
    const { sent } = await tick(job({ id: 99 }), [twin(20, 2)]);
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].eventId, idN(1));
  });

  it('where the newest twin carries no base, the newest twin that has one is used', async () => {
    const { sent } = await tick(job(), [twin(20, 2), twin(30, 3), twin(40, 4, { base_sha: null })]);
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].eventId, idN(3));
  });

  it('the other rows, the scanned row included, point at the chosen row and carry no delivery state of their own (KI 163)', async () => {
    const { sent, recorded, vias } = await tick(job(), [twin(20, 2), twin(40, 4)]);
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual(vias.sort((a, b) => a[0] - b[0]), [[7, 40], [20, 40]], 'every silent row points at the chosen twin 40');
    assert.deepStrictEqual(recorded, [[40, 'delivered']], 'only the answering row records the delivery (KI 196); silent rows get no state of their own');
  });

  it('control: no twins, no change: the scanned row is answered under its own eventId', async () => {
    const { sent } = await tick(job(), []);
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].eventId, idN(1));
  });

  it('control: GitHub twins are finished silently (status is per sha)', async () => {
    const { sent } = await tick(job({ host: 'github', metadata: { supersedable: true } }), [twin(20, 2, { host: 'github', metadata: {} })]);
    assert.strictEqual(sent.length, 1);
    assert.ok(!('eventId' in sent[0]));
  });

  it('control: a failed scan coalesces nothing and answers no twin', async () => {
    const { sent, marks } = await tick(job({ attempts: 9 }), [twin(20, 2)], { status: 'failed', error: 'boom', modules: [] });
    assert.strictEqual(marks.length, 0);
    assert.ok(sent.every((s) => s.eventId !== idN(2)));
  });
});
