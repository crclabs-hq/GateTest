'use strict';

/**
 * ADR-015 A06 (ruling of the review): a console table must never fail, delay or repeat a scan
 * transition. A transition's own statement is main's; its control_events row is a separate
 * best-effort statement AFTER it, opt-in per call. Real PostgreSQL: tests/heavy/control-jobs-pg.test.js.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const store = require('../website/app/lib/scan-queue-store.js');

const flat = (strings) => strings.join('?').replace(/\s+/g, ' ');

function recorder({ rowsFor = () => [{ id: 7 }], failEvent = null, hangEvent = false } = {}) {
  const calls = [];
  const sql = (strings, ...values) => {
    const text = flat(strings);
    calls.push({ text, values });
    if (/INSERT INTO control_events/.test(text)) {
      if (hangEvent) return new Promise(() => {});
      if (failEvent) return Promise.reject(failEvent);
      return Promise.resolve([]);
    }
    return Promise.resolve(rowsFor(text));
  };
  return { sql, calls };
}

const KINDS = store.QUEUE_EVENT_KINDS;
const claim = { claim: { attempts: 1 } };

const transitions = [
  ['enqueueScan', KINDS.enqueued, (sql, o) => store.enqueueScan({ eventId: 'e1', repository: 'o/r', sha: 'a'.repeat(40), sql, ...o })],
  ['markDone', KINDS.done, (sql, o) => store.markDone(7, { ok: true }, sql, { ...claim, ...o })],
  ['markFailed (retry)', KINDS.retry, (sql, o) => store.markFailed(7, 'boom', true, sql, { ...claim, ...o })],
  ['markFailed (dead)', KINDS.dead, (sql, o) => store.markFailed(7, 'boom', false, sql, { ...claim, ...o })],
  ['markNotChecked', KINDS.notChecked, (sql, o) => store.markNotChecked(7, 'why', sql, { ...claim, ...o })],
  ['reclaimStuck', KINDS.reclaimed, (sql, o) => store.reclaimStuck(sql, o)],
];

describe('the transition statement is the queue\'s own; the event is a second statement after it', () => {
  for (const [name, kind, run] of transitions) {
    it(`${name}: default is one statement with no control_events; emit:true adds ONE insert after it`, async () => {
      const plain = recorder();
      await run(plain.sql, {});
      assert.equal(plain.calls.length, 1);
      assert.doesNotMatch(plain.calls[0].text, /control_events/);

      const withEv = recorder();
      await run(withEv.sql, { emit: true });
      assert.equal(withEv.calls.length, 2);
      assert.equal(withEv.calls[0].text, plain.calls[0].text, 'the transition statement is unchanged by emit');
      assert.match(withEv.calls[1].text, /^INSERT INTO control_events/);
      assert.equal(withEv.calls[1].values[0], kind);
      assert.match(withEv.calls[1].values[2], /^\{"id":\d+,"attempts":\d+\}$|^\{"id":\d+,"attempts":null\}$/, 'id and attempts only');
    });

    it(`${name}: an event insert that fails is dropped; the caller gets the transition's own result (control: no emit, same result)`, async () => {
      const bad = recorder({ failEvent: Object.assign(new Error('relation "control_events" does not exist'), { code: '42P01' }) });
      const good = recorder();
      const a = await run(bad.sql, { emit: true });
      const b = await run(good.sql, {});
      assert.deepEqual(a, b);
      assert.equal(bad.calls.length, 2, 'nothing retried');
    });
  }

  it('claim: emit:true adds one insert after the claim; a deferred or idle claim emits nothing', async () => {
    const claimed = recorder({ rowsFor: () => [{ outcome: 'claimed', id: 7, attempts: 1, host: 'gluecron' }] });
    await store.claimNextJobOutcome(claimed.sql, { concurrency: 2, emit: true });
    assert.equal(claimed.calls.length, 2);
    assert.equal(claimed.calls[1].values[0], KINDS.claimed);
    const idle = recorder({ rowsFor: () => [] });
    await store.claimNextJobOutcome(idle.sql, { concurrency: 2, emit: true });
    assert.equal(idle.calls.length, 1);
  });

  it('CONTROL: a stale write (no row moved) emits nothing', async () => {
    const r = recorder({ rowsFor: () => [] });
    const out = await store.markDone(7, {}, r.sql, { ...claim, emit: true });
    assert.deepEqual(out, { updated: false, stale: true });
    assert.equal(r.calls.length, 1);
  });

  it('an event insert that never answers delays the caller by a bounded time, then is dropped', async () => {
    const r = recorder({ hangEvent: true });
    const t0 = Date.now();
    const out = await store.markDone(7, {}, r.sql, { ...claim, emit: true });
    const ms = Date.now() - t0;
    assert.equal(out.updated, true);
    assert.ok(ms >= 400 && ms < 3000, `waited ${ms} ms`);
  });

  it('breaker: a hung insert costs one bound per request, not one per event (reclaim of 5 rows sends ONE insert)', async () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, attempts: 1, status: 'queued', host: 'github' }));
    const r = recorder({ hangEvent: true, rowsFor: () => rows });
    const sink = { written: 0, dropped: 0, reason: null };
    const t0 = Date.now();
    const out = await store.reclaimStuck(r.sql, { emit: true, sink });
    assert.equal(out.requeued, 5);
    assert.ok(Date.now() - t0 < 2500);
    assert.equal(r.calls.filter((c) => /control_events/.test(c.text)).length, 1, 'later emits were skipped without a statement');
    assert.deepEqual([sink.dropped, sink.skipped, sink.reason, sink.skippedReason], [5, 4, 'event write timed out', 'skipped after first drop']);
  });

  it('breaker, control: without a hang every event is written', async () => {
    const rows = Array.from({ length: 3 }, (_, i) => ({ id: i + 1, attempts: 1, status: 'queued', host: 'github' }));
    const r = recorder({ rowsFor: () => rows });
    const sink = { written: 0, dropped: 0, reason: null };
    await store.reclaimStuck(r.sql, { emit: true, sink });
    assert.deepEqual([sink.written, sink.dropped], [3, 0]);
  });

  it('withQueueEvents turns emission on for every transition and leaves the rest alone', async () => {
    const on = store.withQueueEvents(store);
    assert.equal(on.enqueueScan, store.enqueueScan);
    const r = recorder();
    await on.markDone(7, {}, r.sql, claim);
    assert.equal(r.calls.length, 2);
    const q = recorder({ rowsFor: () => [{ outcome: 'claimed', id: 7, attempts: 1 }] });
    await on.claimNextJob(q.sql, { concurrency: 2 });
    assert.equal(q.calls.length, 2);
  });

  // Rows that change state as a side effect of another transition reach the feed too:
  // twins a finished scan answered (done) and heads a newer request superseded (not_checked).
  it('markDone with coalesce: the finished row and each twin it answered emit done, in that order', async () => {
    const rows = [{ id: 7, kind: 'self' }, { id: 8, kind: 'twin', host: 'gluecron' }, { id: 9, kind: 'twin', host: 'gluecron' }];
    const r = recorder({ rowsFor: () => rows });
    const out = await store.markDone(7, {}, r.sql, { ...claim, coalesce: true, host: 'gluecron', emit: true });
    assert.deepEqual(out.twins.map((t) => t.id), [8, 9]);
    const ev = r.calls.slice(1);
    assert.equal(ev.length, 3);
    assert.deepEqual(ev.map((c) => c.values[0]), [KINDS.done, KINDS.done, KINDS.done]);
    assert.deepEqual(ev.map((c) => JSON.parse(c.values[2]).id), [7, 8, 9]);
    const quiet = recorder({ rowsFor: () => rows });
    await store.markDone(7, {}, quiet.sql, { ...claim, coalesce: true, host: 'gluecron' });
    assert.equal(quiet.calls.length, 1, 'control: without emit, twins add no statement');
  });

  it('enqueueScan with supersede: the new row emits enqueued and each superseded row emits not_checked', async () => {
    const r = recorder({ rowsFor: () => [{ id: 5, superseded: 2, superseded_ids: [3, 4] }] });
    const out = await store.enqueueScan({ eventId: 'e2', repository: 'o/r', sha: 'b'.repeat(40), host: 'gluecron', supersedes: true, sql: r.sql, emit: true });
    assert.deepEqual(out.supersededIds, [3, 4]);
    const ev = r.calls.slice(1);
    assert.deepEqual(ev.map((c) => c.values[0]), [KINDS.enqueued, KINDS.notChecked, KINDS.notChecked]);
    assert.deepEqual(ev.map((c) => JSON.parse(c.values[2]).id), [5, 3, 4]);
    const none = recorder({ rowsFor: () => [{ id: 5, superseded: 0, superseded_ids: [] }] });
    await store.enqueueScan({ eventId: 'e3', repository: 'o/r', sha: 'b'.repeat(40), host: 'gluecron', supersedes: true, sql: none.sql, emit: true });
    assert.equal(none.calls.length, 2, 'control: nothing superseded, only enqueued is emitted');
  });

  it('the store header says the feed is not the source of truth and may have gaps', () => {
    const src = require('node:fs').readFileSync(require.resolve('../website/app/lib/scan-queue-store.js'), 'utf8');
    assert.match(src, /NOT the\n \* source of truth/);
    assert.match(src, /may have\n \* gaps/);
  });
});
