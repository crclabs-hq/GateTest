'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { loadFixture, evidenceWeight, parseNearby } = require('../src/core/finding-labels-contract');
const { processLabelBatch, MAX_BODY_BYTES } = require('../website/app/lib/events-labels');
const { SchemaNotCheckedError } = require('../website/app/lib/migrate/require-schema');

const SECRET = 'unit-test-emitter-secret-0123456789';
const ENV = { MERJAX_EMITTER_SECRET: SECRET };
const NOW = () => Date.parse('2026-11-20T10:00:30Z');
const fixture = loadFixture();
const sign = (raw, s = SECRET) => `sha256=${crypto.createHmac('sha256', s).update(raw).digest('hex')}`;
const dummySql = async () => [];
const makeStore = (onRecord) => {
  const rejects = [];
  return { rejects, recordFindingLabels: async (_s, b) => onRecord(b), recordLabelReject: async (_s, info) => { rejects.push(info); } };
};
const invoke = (raw, store, opts = {}) => processLabelBatch({
  rawBody: raw, signatureHeader: opts.sig !== undefined ? opts.sig : sign(raw),
  env: opts.env || ENV, sql: dummySql, labelsStore: store, now: opts.now || NOW,
});

describe('POST /api/events/labels pure handler (ADR-025 stage 2)', () => {
  it('fails closed on missing secret (503) and bad/missing HMAC or Bearer-only (401)', async () => {
    const raw = JSON.stringify(fixture.valid[0].batch);
    const store = makeStore(async () => ({ ok: true, accepted: 1, duplicates: 0, total: 1 }));
    const noSec = await invoke(raw, store, { env: {} });
    assert.deepEqual([noSec.status, noSec.headers['Cache-Control']], [503, 'private, no-store']);
    for (const sig of [null, '', `Bearer ${SECRET}`, sign(raw, 'wrong')]) {
      const r = await invoke(raw, store, { sig });
      assert.deepEqual([r.status, r.headers['Cache-Control']], [401, 'private, no-store']);
    }
  });

  it('accepts every valid fixture batch (202) and marks repeats as 200 duplicate', async () => {
    for (const item of fixture.valid) {
      const n = item.batch.labels.length;
      const r = await invoke(JSON.stringify(item.batch), makeStore(async () => ({ ok: true, accepted: n, duplicates: 0, total: n })));
      assert.equal(r.status, 202, item.name);
      assert.deepEqual(r.body, { accepted: n, duplicates: 0, total: n });
      assert.equal(r.headers['Cache-Control'], 'private, no-store');
    }
    const dup = await invoke(JSON.stringify(fixture.valid[0].batch), makeStore(async () => ({ ok: true, accepted: 0, duplicates: 1, total: 1 })));
    assert.deepEqual([dup.status, dup.body.duplicate], [200, true]);
  });

  it('refuses invalid fixture batches, bad JSON (400), and >128KiB payloads (413) with reject audit', async () => {
    for (const item of fixture.invalid) {
      const store = makeStore(async () => { throw new Error('must not write invalid batch'); });
      const r = await invoke(JSON.stringify(item.batch), store);
      assert.equal(r.status, 400, item.name);
      assert.equal(store.rejects[0].reason, 'schema_invalid');
    }
    const store = makeStore(async () => { throw new Error('unreachable'); });
    assert.equal((await invoke('{bad', store)).status, 400);
    assert.equal((await invoke('x'.repeat(MAX_BODY_BYTES + 1), store)).status, 413);
    assert.equal(store.rejects.at(-1).reason, 'payload_too_large');
  });

  it('enforces replay window on emittedAt (300s past, 60s future)', async () => {
    const baseMs = Date.parse('2026-11-20T10:00:00Z');
    const at = async (sec) => {
      const store = makeStore(async () => ({ ok: true, accepted: 1, duplicates: 0, total: 1 }));
      const raw = JSON.stringify({ ...fixture.valid[0].batch, emittedAt: new Date(baseMs + sec * 1000).toISOString() });
      return { res: await invoke(raw, store, { now: () => baseMs }), rejects: store.rejects };
    };
    assert.equal((await at(-299)).res.status, 202);
    assert.equal((await at(59)).res.status, 202);
    const stale = await at(-301);
    assert.deepEqual([stale.res.status, stale.res.body.error, stale.rejects[0].reason], [401, 'stale_batch', 'stale_batch']);
    assert.equal((await at(61)).res.status, 401);
    for (const badDate of ['2026-02-31T10:00:00Z', '2026-04-31T10:00:00Z', '2026-02-29T10:00:00Z']) {
      const store = makeStore(async () => { throw new Error('must not write rollover date'); });
      const r = await invoke(JSON.stringify({ ...fixture.valid[0].batch, emittedAt: badDate }), store);
      assert.deepEqual([r.status, store.rejects[0].reason], [400, 'schema_invalid'], badDate);
    }
    for (const okDate of ['2026-02-28T10:00:00Z', '2024-02-29T10:00:00Z']) {
      const r = await invoke(JSON.stringify({ ...fixture.valid[0].batch, emittedAt: okDate }), makeStore(async () => ({ ok: true, accepted: 1, duplicates: 0, total: 1 })), { now: () => Date.parse(okDate) });
      assert.equal(r.status, 202, okDate);
    }
  });

  it('maps cross-repo unknown_finding_id (422 + reject) and schema_not_checked (503)', async () => {
    const raw = JSON.stringify(fixture.valid[0].batch);
    const crossStore = makeStore(async () => ({ ok: false, code: 'unknown_finding_id', unknownIds: [`f1_${'0'.repeat(32)}`] }));
    const r422 = await invoke(raw, crossStore);
    assert.deepEqual([r422.status, r422.body.error, crossStore.rejects[0].reason], [422, 'unknown_finding_id', 'unknown_finding_id']);

    const behindStore = makeStore(async () => { throw new SchemaNotCheckedError('schema at 16, needs 17'); });
    const r503 = await invoke(raw, behindStore);
    assert.deepEqual([r503.status, r503.body.error, r503.body.reason, r503.headers['Cache-Control']], [503, 'not_checked', 'schema_behind', 'private, no-store']);
  });

  it('computes ADR-025 §2.3 weights (only inline markers step down 0.5 -> 0.25 when untrusted)', () => {
    assert.deepEqual([parseNearby('fix-touched-nearby(3)'), parseNearby('fix-touched-line')], [3, null]);
    assert.deepEqual([evidenceWeight('fix-touched-line', true), evidenceWeight('fix-touched-line', false)], [1.0, 1.0]);
    assert.deepEqual([evidenceWeight('fix-touched-nearby(3)', true), evidenceWeight('fix-touched-nearby(3)', false)], [0.5, 0.5]);
    assert.deepEqual([evidenceWeight('fix-touched-nearby(4)', true), evidenceWeight('fix-touched-nearby(4)', false)], [0.25, 0.25]);
    assert.deepEqual([evidenceWeight('gatetestignore', true), evidenceWeight('gatetestignore', false)], [0.5, 0.5]);
    assert.deepEqual([evidenceWeight('inline-marker:secrets-ok', true), evidenceWeight('inline-marker:secrets-ok', false)], [0.5, 0.25]);
    assert.deepEqual([evidenceWeight('error-ok', true), evidenceWeight('error-ok', false)], [0.5, 0.25]);
  });
});
