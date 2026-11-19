'use strict';
// Merjax `supersedes` (2026-11-19). From arming time Merjax asks GateTest to scan an armed PR's
// head, and when the head moves it names the earlier request in `supersedes`, so that head's
// still-queued scan is dropped. The SQL behaviour (only the named row, only while queued, same
// repository, PR and host) is proven on a real PostgreSQL in
// tests/heavy/scan-queue-real-postgres.test.js ("explicit supersedes"). This file pins the
// wire: Merjax's own fixture of what it sends (docs/contracts/git-host/
// events-push.sent-by-merjax.json, copied from merjax.com ccantynz/merjax.com at 33a6ae71f3,
// 6623 bytes) is accepted, `supersedes` reaches the queue as the named event id, and a value
// that is present but not a usable id is a 400, never silently ignored.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { validatePushPayload, processPushEvent } = require('../website/app/lib/events-push.js');
const { SUPERSEDES_MAX_LEN } = require('../website/app/lib/scan-queue-store.js');

const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'contracts', 'git-host', 'events-push.sent-by-merjax.json'), 'utf8'));
const SECRET = 'test-emitter-secret-0123456789abcdef';
// The fixture normalises emittedAt to a placeholder; the wire carries a real instant.
const wire = (body) => ({ ...body, emittedAt: '2026-11-19T08:00:00.000Z' });

function queueStore(enqueueResult = { duplicate: false, id: 1, superseded: 0 }) {
  const calls = [];
  return {
    calls,
    getQueueDepth: async () => 0,
    enqueueScan: async (args) => { calls.push(args); return enqueueResult; },
  };
}
const post = (body, store) => processPushEvent({
  rawBody: JSON.stringify(body),
  signatureHeader: null,
  authorizationHeader: `Bearer ${SECRET}`,
  env: { GLUECRON_EMITTER_SECRET: SECRET },
  sql: async () => [],
  queueStore: store,
});

describe('events-push: Merjax\'s fixture of what it sends is accepted', () => {
  it('the fixture is the one with supersedes (guards against an old copy)', () => {
    const named = FIXTURE.events.filter((e) => typeof e.body.supersedes === 'string');
    assert.strictEqual(named.length, 1, 'exactly one fixture event carries supersedes');
    const replaced = FIXTURE.events.find((e) => e.body.eventId === named[0].body.supersedes);
    assert.ok(replaced, 'supersedes names another event in the same fixture');
    assert.strictEqual(replaced.body.pullRequestNumber, named[0].body.pullRequestNumber, 'the same PR');
    assert.notStrictEqual(replaced.body.sha, named[0].body.sha, 'at a different head');
  });

  for (const ev of FIXTURE.events) {
    it(`${ev.name}: 202, and supersedes reaches the queue as the named id (or null)`, async () => {
      const store = queueStore();
      const res = await post(wire(ev.body), store);
      assert.strictEqual(res.status, 202, JSON.stringify(res.body));
      assert.strictEqual(store.calls.length, 1);
      const call = store.calls[0];
      assert.strictEqual(call.supersedesEventId, typeof ev.body.supersedes === 'string' ? ev.body.supersedes : null);
      assert.strictEqual(call.supersedes, true, 'a sender-supplied eventId makes the row supersedable');
      assert.strictEqual(call.pullRequestNumber, ev.body.pullRequestNumber === undefined ? null : ev.body.pullRequestNumber);
    });
  }

  it('the 202 says how many queued scans the supersede dropped, so the sender can see it took effect', async () => {
    const withSup = FIXTURE.events.find((e) => typeof e.body.supersedes === 'string').body;
    const dropped = await post(wire(withSup), queueStore({ duplicate: false, id: 2, superseded: 1 }));
    assert.deepStrictEqual(dropped.body, { queued: true, eventId: withSup.eventId, superseded: 1 });
    const nothing = await post(wire(withSup), queueStore({ duplicate: false, id: 2, superseded: 0 }));
    assert.strictEqual(nothing.body.superseded, 0, 'named but nothing queued to drop: says 0, never omits it');
    const plain = FIXTURE.events.find((e) => e.body.supersedes === undefined).body;
    assert.deepStrictEqual((await post(wire(plain), queueStore())).body, { queued: true, eventId: plain.eventId });
  });
});

describe('events-push: a supersedes that is not a usable id is rejected', () => {
  const base = wire(FIXTURE.events.find((e) => typeof e.body.supersedes === 'string').body);
  for (const [label, bad] of [['a number', 7], ['an empty string', ''], ['an object', { id: 'x' }], ['an array', ['x']], [`${SUPERSEDES_MAX_LEN + 1} chars`, 'x'.repeat(SUPERSEDES_MAX_LEN + 1)]]) {
    it(`${label}: 400 malformed, nothing queued`, async () => {
      const store = queueStore();
      const res = await post({ ...base, supersedes: bad }, store);
      assert.strictEqual(res.status, 400);
      assert.match(res.body.error, /supersedes/);
      assert.strictEqual(store.calls.length, 0);
    });
  }

  it(`control: exactly ${SUPERSEDES_MAX_LEN} chars and an explicit null are accepted`, () => {
    assert.strictEqual(validatePushPayload({ ...base, supersedes: 'x'.repeat(SUPERSEDES_MAX_LEN) }).ok, true);
    const nul = validatePushPayload({ ...base, supersedes: null });
    assert.strictEqual(nul.ok, true);
    assert.strictEqual(nul.payload.supersedes, null);
  });

  it('a legacy-shape body (no eventType) keeps its supersedes', async () => {
    const legacy = { ...base };
    delete legacy.eventType;
    delete legacy.emittedAt;
    const store = queueStore();
    const res = await post(legacy, store);
    assert.strictEqual(res.status, 202, JSON.stringify(res.body));
    assert.strictEqual(store.calls[0].supersedesEventId, base.supersedes);
  });
});
