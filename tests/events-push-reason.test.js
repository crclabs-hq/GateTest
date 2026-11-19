'use strict';
// Merjax sends `reason: "merge_gate"` for an armed head its merge gate waits on (2026-11-19).
// The claim side (merge-gate first, a starvation guard) is proven on real PostgreSQL in
// tests/heavy/scan-queue-real-postgres.test.js "merge-gate priority". Here: the wire.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { validatePushPayload, processPushEvent } = require('../website/app/lib/events-push.js');
const { QUEUE_REASON_MAX_LEN, MERGE_GATE_REASON } = require('../website/app/lib/scan-queue-store.js');

const SECRET = 'test-emitter-secret-0123456789abcdef';
const body = (over = {}) => ({
  eventId: '11111111-2222-3333-4444-555555555555', eventType: 'push.received', emittedAt: '2026-11-19T11:00:00.000Z',
  repository: 'o/r', sha: 'a'.repeat(40), ref: 'refs/heads/armed', pullRequestNumber: 7, ...over,
});
function store() {
  const calls = [];
  return { calls, getQueueDepth: async () => 0, enqueueScan: async (a) => { calls.push(a); return { duplicate: false, id: 1 }; } };
}
const post = (b, s) => processPushEvent({ rawBody: JSON.stringify(b), signatureHeader: null, authorizationHeader: `Bearer ${SECRET}`, env: { GLUECRON_EMITTER_SECRET: SECRET }, sql: async () => [], queueStore: s });

describe('events-push: reason', () => {
  it('merge_gate reaches the queue row as metadata.reason', async () => {
    const s = store();
    const res = await post(body({ reason: MERGE_GATE_REASON }), s);
    assert.strictEqual(res.status, 202);
    assert.strictEqual(s.calls[0].metadata.reason, 'merge_gate');
  });
  it('an unknown well-formed reason is kept (case-folded), and gets no priority by name', async () => {
    const s = store();
    await post(body({ reason: 'Push' }), s);
    assert.strictEqual(s.calls[0].metadata.reason, 'push');
  });
  it('control: no reason, or null, stores none', async () => {
    for (const over of [{}, { reason: null }]) {
      const s = store();
      await post(body(over), s);
      assert.strictEqual(s.calls[0].metadata && s.calls[0].metadata.reason, undefined);
    }
  });
  for (const [label, bad] of [['a number', 1], ['empty', ''], ['spaces', 'merge gate'], ['an object', { a: 1 }], [`${QUEUE_REASON_MAX_LEN + 1} chars`, 'x'.repeat(QUEUE_REASON_MAX_LEN + 1)], ['a leading dash', '-x']]) {
    it(`${label}: 400, nothing queued`, async () => {
      const s = store();
      const res = await post(body({ reason: bad }), s);
      assert.strictEqual(res.status, 400);
      assert.match(res.body.error, /reason/);
      assert.strictEqual(s.calls.length, 0);
    });
  }
  it(`control: exactly ${QUEUE_REASON_MAX_LEN} chars passes`, () => {
    assert.strictEqual(validatePushPayload(body({ reason: 'x'.repeat(QUEUE_REASON_MAX_LEN) })).ok, true);
  });
  it('a legacy-shape body (no eventType) keeps its reason', async () => {
    const legacy = body({ reason: 'merge_gate' });
    delete legacy.eventType; delete legacy.emittedAt;
    const s = store();
    const res = await post(legacy, s);
    assert.strictEqual(res.status, 202, JSON.stringify(res.body));
    assert.strictEqual(s.calls[0].metadata.reason, 'merge_gate');
  });
});
