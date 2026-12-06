// The status callback to Merjax echoes the eventId Merjax sent with the event the
// scan was queued from (their contract, PR #8676). Present only when Merjax sent a
// valid one; never invented, never null, never our derived idempotency key.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const lib = (f) => require(path.resolve(__dirname, '..', 'website', 'app', 'lib', f));
const { buildGluecronPayload, validEventId, eventIdArgOf } = lib('gluecron-callback.js');
const { processPushEvent } = lib('events-push.js');
const { runWorkerTick } = lib('scan-worker.js');

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const SHA = 'a'.repeat(40);
const base = { repository: 'o/r', sha: SHA, ref: 'refs/heads/main', scanResult: { totalIssues: 0, modules: [{}], duration: 5 } };

describe('buildGluecronPayload eventId', () => {
  it('a valid id is echoed exactly, top level', () => {
    assert.strictEqual(buildGluecronPayload({ ...base, eventId: ID }).eventId, ID);
    const upper = ID.toUpperCase();
    assert.strictEqual(buildGluecronPayload({ ...base, eventId: upper }).eventId, upper);
  });

  it('missing or invalid ids are omitted: no key at all, not null, not invented', () => {
    const bad = [undefined, null, '', 42, {}, [ID], ID + 'x', ID.slice(1), 'z'.repeat(36), ID.replace(/-/g, '_'), ` ${ID.slice(1)}`];
    for (const eventId of bad) {
      const p = buildGluecronPayload({ ...base, eventId });
      assert.ok(!('eventId' in p), `no eventId key for ${JSON.stringify(eventId)}`);
    }
    assert.ok(!('eventId' in buildGluecronPayload(base)));
  });

  it('the payload is otherwise unchanged: a no-id fixture has exactly the 38f5a105 keys plus `coverage` (v2), `pullRequestNumber`, and `retryable` (v3); an id adds only eventId', () => {
    const without = buildGluecronPayload(base);
    assert.deepStrictEqual(Object.keys(without), ['repository', 'sha', 'ref', 'status', 'summary', 'coverage', 'pullRequestNumber', 'retryable', 'details', 'durationMs']);
    const { eventId, ...rest } = buildGluecronPayload({ ...base, eventId: ID });
    assert.strictEqual(eventId, ID);
    assert.deepStrictEqual(rest, without);
  });

  it('a read-partial interim payload (pending) echoes the id too', () => {
    const p = buildGluecronPayload({ ...base, readRetrying: true, eventId: ID });
    assert.strictEqual(p.eventId, ID);
  });
});

describe('eventIdArgOf (job metadata to callback argument)', () => {
  it('reads object and JSON-string metadata; yields {} otherwise', () => {
    assert.deepStrictEqual(eventIdArgOf({ metadata: { eventId: ID } }), { eventId: ID });
    assert.deepStrictEqual(eventIdArgOf({ metadata: JSON.stringify({ eventId: ID }) }), { eventId: ID });
    for (const metadata of [null, undefined, {}, { eventId: 'nope' }, { eventId: null }, 'not json', { callback: {} }]) {
      assert.deepStrictEqual(eventIdArgOf({ metadata }), {});
    }
    assert.deepStrictEqual(eventIdArgOf(null), {});
    assert.strictEqual(validEventId(ID), ID);
  });
});

describe('intake stores the sender id, and only the sender id', () => {
  const SECRET = 's3cret';
  const run = async (body) => {
    const calls = [];
    const queueStore = { getQueueDepth: async () => 0, enqueueScan: async (a) => { calls.push(a); return { duplicate: false, id: 1 }; } };
    const out = await processPushEvent({
      rawBody: JSON.stringify(body), authorizationHeader: `Bearer ${SECRET}`, env: { GLUECRON_EMITTER_SECRET: SECRET },
      sql: () => {}, queueStore, fetchImpl: null, baseUrl: null,
    });
    assert.strictEqual(out.status, 202);
    return calls[0];
  };
  const legacy = { repository: 'o/r', ref: 'refs/heads/main', sha: SHA, source: 'gluecron', mode: 'async' };

  it('a valid sent id lands in metadata.eventId (legacy and Signal Bus shapes)', async () => {
    assert.deepStrictEqual((await run({ ...legacy, eventId: ID })).metadata, { eventId: ID });
    const bus = { eventId: ID, eventType: 'push.received', repository: 'o/r', sha: SHA, ref: 'refs/heads/main', pullRequestNumber: null, emittedAt: '2026-04-15T12:00:00Z' };
    assert.deepStrictEqual((await run(bus)).metadata, { eventId: ID });
  });

  it('no id sent: the derived idempotency key is NOT stored as the echo id', async () => {
    const a = await run(legacy);
    assert.ok(typeof a.eventId === 'string' && a.eventId.length === 36, 'a derived queue key exists');
    assert.ok(!('metadata' in a), 'but nothing is stored to echo');
  });

  it('an invalid sent id is dropped from metadata', async () => {
    const bus = { eventId: 'evt-1', eventType: 'push.received', repository: 'o/r', sha: SHA, ref: 'refs/heads/main', pullRequestNumber: null, emittedAt: '2026-04-15T12:00:00Z' };
    assert.ok(!('metadata' in (await run(bus))));
  });
});

describe('worker passes the job eventId to the callback', () => {
  const jobOf = (over = {}) => ({ id: 7, event_id: 'e', repository: 'o/r', sha: SHA, ref: 'refs/heads/main', pull_request_number: 3, attempts: 1, host: 'gluecron', metadata: null, ...over });
  const tick = async (job, scanResult) => {
    const calls = { requeue: 0 };
    const queueStore = {
      reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
      claimNextJob: async () => job,
      markDone: async () => ({ updated: true, stale: false }),
      markFailed: async () => ({ updated: true, stale: false }),
      markNotChecked: async () => ({ updated: true, stale: false }),
      requeueForReadRetry: async () => { calls.requeue++; return { updated: true, stale: false, retried: true }; },
    };
    const sent = [];
    await runWorkerTick({ sql: () => [], queueStore, runScan: async () => scanResult, sendCallback: async (a) => { sent.push(a); } });
    return { sent, calls };
  };
  const base0 = { status: 'complete', modules: [{ name: 'm', status: 'passed' }], totalIssues: 0, engineMeta: { gateStatus: 'PASSED' } };
  const clean = base0;
  const deadlinePartial = { ...base0, readCoverage: { intended: 200, unread: 129, statuses: { deadline: 129 }, unreadPaths: [] } };

  it('a Merjax-originated job carries its id; a job without one carries no eventId key', async () => {
    const { sent } = await tick(jobOf({ metadata: { eventId: ID } }), clean);
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].eventId, ID);
    assert.strictEqual(buildGluecronPayload(sent[0]).eventId, ID);
    const none = await tick(jobOf(), clean);
    assert.ok(!('eventId' in none.sent[0]));
    assert.ok(!('eventId' in buildGluecronPayload(none.sent[0])));
  });

  it('a GitHub-originated job has no eventId', async () => {
    const { sent } = await tick(jobOf({ host: 'github' }), clean);
    assert.strictEqual(sent.length, 1);
    assert.ok(!('eventId' in sent[0]));
  });

  it('a read-partial re-queue echoes the ORIGINAL id on the interim callback, and the retry run echoes it again', async () => {
    const first = await tick(jobOf({ metadata: { eventId: ID } }), deadlinePartial);
    assert.strictEqual(first.calls.requeue, 1);
    assert.strictEqual(first.sent.length, 1);
    assert.strictEqual(first.sent[0].readRetrying, true);
    assert.strictEqual(first.sent[0].eventId, ID);
    // The requeue SQL merges into metadata, so the retry run reads the same row metadata plus readRetry.
    const retry = await tick(jobOf({ attempts: 2, metadata: { eventId: ID, readRetry: { count: 1 } } }), deadlinePartial);
    assert.strictEqual(retry.calls.requeue, 0);
    assert.strictEqual(retry.sent[0].eventId, ID);
  });
});
