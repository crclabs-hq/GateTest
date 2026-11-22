'use strict';
/**
 * GT-3.15 — hosted-scan slot usage where the queue is read: the store's
 * getQueueStats (this file), and /api/status, which returns it. (The admin
 * Overview is tests/admin-overview-slots.test.js; the SQL itself runs on a
 * real PostgreSQL in tests/heavy/scan-queue-real-postgres.test.js.)
 *
 * What is pinned, each with the control that makes the pin mean something:
 *   - a queue AT the cap (every slot held by a live worker) reads at_cap and is
 *     NEVER a dead worker; a slot whose heartbeat is older than the store's
 *     stale window reads dead_worker. Same classifier, both sides.
 *   - the cap N is the store's scanConcurrency() and "dead" is the store's
 *     SLOT_STALE_SECONDS — the statement binds those constants, not copies.
 *   - a slot read that cannot answer, or answers nonsense, is "not checked"
 *     with a reason — never zeros (Doctrine #1) — and never takes the counts
 *     down with it.
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const store = require('../website/app/lib/scan-queue-store.js');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { loadHealthReader } = require('./helpers/platform-health-reader');

const { classifySlotUsage, readSlotUsage, getQueueStats, SLOT_STALE_SECONDS, MAX_ATTEMPTS } = store;

/** A scan_slots aggregate row as Postgres returns it (ints). */
const row = (over = {}) => ({ seeded: 2, live: 0, dead: 0, over_cap_live: 0, oldest_beat_s: null, due: 0, ...over });
const classify = (cap, over) => classifySlotUsage({ cap, ...row(over) });

/** A fake sql tag that answers the slot statement and the counts statement separately and records both. */
function fakeSql({ slots = () => [row()], counts = () => [{ status: 'queued', n: 3, oldest_age_s: 120 }, { status: 'running', n: 2, oldest_age_s: 10 }] } = {}) {
  const calls = [];
  const sql = async (strings, ...values) => {
    const text = strings.join('?');
    calls.push({ text, values });
    return /FROM scan_slots/.test(text) ? slots(text, values) : counts(text, values);
  };
  sql.calls = calls;
  return sql;
}

describe('classifySlotUsage — a queue at the cap is busy, a silent slot is a dead worker', () => {
  it('control (at the cap): every slot held by a live worker → at_cap, 0 dead, whatever the cap', () => {
    for (let cap = 1; cap <= store.SCAN_CONCURRENCY_MAX; cap += 1) {
      const u = classify(cap, { seeded: cap, live: cap, oldest_beat_s: SLOT_STALE_SECONDS - 1, due: 5 });
      assert.equal(u.state, 'at_cap', `cap ${cap}`);
      assert.equal(u.dead_worker_slots, 0, `cap ${cap}: a live holder is not a dead worker`);
      assert.deepEqual([u.cap, u.held, u.live], [cap, cap, cap]);
      assert.doesNotMatch(u.summary, /dead/);
      assert.match(u.summary, new RegExp(`${cap} of ${cap} slot`));
    }
  });

  it('control (dead worker): one slot silent past the stale window → dead_worker, and it says so', () => {
    const u = classify(2, { live: 1, dead: 1, oldest_beat_s: SLOT_STALE_SECONDS + 150 });
    assert.equal(u.state, 'dead_worker');
    assert.deepEqual([u.held, u.live, u.dead_worker_slots], [2, 1, 1]);
    assert.equal(u.oldest_heartbeat_age_s, SLOT_STALE_SECONDS + 150);
    assert.match(u.summary, /1 of 2 slots held by a dead worker/);
    assert.match(u.summary, new RegExp(`no heartbeat for over ${SLOT_STALE_SECONDS} s`));
  });

  it('exhaustive: dead_worker if and only if a slot is dead; at_cap whenever every slot is live — over every count the store can produce', () => {
    let seen = 0;
    for (let cap = 1; cap <= 4; cap += 1) {
      for (let seeded = 0; seeded <= cap; seeded += 1) {
        for (let live = 0; live <= seeded; live += 1) {
          for (let dead = 0; live + dead <= seeded; dead += 1) {
            for (const over of [0, 1]) {
              const held = live + dead;
              const u = classify(cap, { seeded, live, dead, over_cap_live: over, oldest_beat_s: held ? 30 : null, due: 2 });
              seen += 1;
              assert.equal(u.state === 'dead_worker', dead > 0, JSON.stringify({ cap, seeded, live, dead, over }));
              if (live === cap) assert.equal(u.state, 'at_cap', 'every slot live: at the cap');
              if (dead === 0) assert.notEqual(u.state, 'dead_worker');
              assert.equal(u.held, held);
            }
          }
        }
      }
    }
    assert.ok(seen > 100, `the sweep covered ${seen} shapes`);
  });

  it('idle, busy and draining are told apart', () => {
    assert.equal(classify(2).state, 'idle');
    assert.equal(classify(2).oldest_heartbeat_age_s, null, 'nothing held has no heartbeat age (null, not 0)');
    assert.equal(classify(2, { live: 1, oldest_beat_s: 10 }).state, 'busy');
    const d = classify(2, { live: 1, over_cap_live: 1, oldest_beat_s: 10, due: 4 });
    assert.equal(d.state, 'draining');
    assert.match(d.summary, /above the cap is still held/);
  });

  it('deferred-at-cap is what the next tick would defer: due work only when no slot can be claimed', () => {
    // At the cap with work waiting: deferred (the tick returns deferred:'concurrency-cap').
    assert.equal(classify(2, { live: 2, oldest_beat_s: 5, due: 3 }).deferred_at_cap, 3);
    assert.match(classify(2, { live: 2, oldest_beat_s: 5, due: 3 }).summary, /3 due jobs deferred until a slot frees/);
    assert.match(classify(2, { live: 2, oldest_beat_s: 5, due: 1 }).summary, /1 due job deferred/);
    // At the cap with nothing due: busy, nothing deferred.
    assert.equal(classify(2, { live: 2, oldest_beat_s: 5, due: 0 }).deferred_at_cap, 0);
    // A dead worker's slot is taken over by the next claim, a free slot is claimed, a missing row is recreated: none defer.
    assert.equal(classify(2, { live: 1, dead: 1, oldest_beat_s: 200, due: 3 }).deferred_at_cap, 0);
    assert.equal(classify(2, { live: 1, oldest_beat_s: 5, due: 3 }).deferred_at_cap, 0);
    assert.equal(classify(2, { seeded: 0, due: 3 }).deferred_at_cap, 0);
    // A live slot above a lowered cap blocks every claim, a free slot below it included.
    assert.equal(classify(2, { live: 1, over_cap_live: 1, oldest_beat_s: 5, due: 3 }).deferred_at_cap, 3);
  });

  it('a malformed or self-contradicting read throws — never a zero (so the surface says not checked)', () => {
    for (const bad of [
      row({ seeded: 'many' }),
      row({ live: null }),
      row({ dead: -1 }),
      row({ due: 1.5 }),
      row({ seeded: 1, live: 1, dead: 1, oldest_beat_s: 5 }), // more held than seeded
      row({ seeded: 3 }), // more seeded than the cap
      row({ live: 1, oldest_beat_s: null }), // held, but no heartbeat time
    ]) {
      assert.throws(() => classify(2, bad), /malformed|inconsistent|no heartbeat/, JSON.stringify(bad));
    }
    assert.throws(() => classifySlotUsage(null), /no row/);
    assert.throws(() => classifySlotUsage({ cap: 0, ...row() }), /malformed cap/);
    // Control: numeric strings (a driver that returns counts as text) are accepted when they are whole numbers.
    assert.equal(classify(2, { live: '1', oldest_beat_s: '12', due: '0' }).live, 1);
  });
});

describe('readSlotUsage — the cap and the stale window are the store\'s own', () => {
  const saved = process.env.GATETEST_SCAN_CONCURRENCY;
  afterEach(() => {
    if (saved === undefined) delete process.env.GATETEST_SCAN_CONCURRENCY;
    else process.env.GATETEST_SCAN_CONCURRENCY = saved;
  });

  it('binds the cap from scanConcurrency() (default 2, GATETEST_SCAN_CONCURRENCY when set), the stale window and MAX_ATTEMPTS', async () => {
    delete process.env.GATETEST_SCAN_CONCURRENCY;
    const sql = fakeSql({ slots: () => [row({ seeded: 2, live: 2, oldest_beat_s: 8 })] });
    const u = await readSlotUsage(sql);
    assert.equal(u.cap, store.SCAN_CONCURRENCY_DEFAULT);
    assert.deepEqual(sql.calls[0].values, [store.SCAN_CONCURRENCY_DEFAULT, SLOT_STALE_SECONDS, MAX_ATTEMPTS]);

    process.env.GATETEST_SCAN_CONCURRENCY = '3';
    const sql3 = fakeSql({ slots: () => [row({ seeded: 3, live: 1, oldest_beat_s: 8 })] });
    const u3 = await readSlotUsage(sql3);
    assert.equal(u3.cap, 3);
    assert.equal(u3.cap, store.scanConcurrency());
    assert.equal(sql3.calls[0].values[0], 3);
    assert.equal(u3.stale_after_s, SLOT_STALE_SECONDS);
    assert.equal(u3.heartbeat_every_s, store.SLOT_HEARTBEAT_SECONDS);
  });

  it('judges "dead" with the claim\'s predicate: claimed_at older than the stale window (text pin; the real-PG test runs it)', async () => {
    const sql = fakeSql({ slots: () => [row()] });
    await readSlotUsage(sql);
    const text = sql.calls[0].text;
    assert.match(text, /s\.claimed_at < NOW\(\) - make_interval\(secs => cfg\.stale_s\)\)::int AS dead/);
    assert.match(text, /s\.claimed_at >= NOW\(\) - make_interval\(secs => cfg\.stale_s\)\)::int AS live/);
  });

  it('rejects when the read cannot answer (no row, a throw) and without sql — it never invents zeros', async () => {
    await assert.rejects(() => readSlotUsage(fakeSql({ slots: () => [] })), /no row/);
    await assert.rejects(() => readSlotUsage(fakeSql({ slots: () => { throw new Error('connection reset'); } })), /connection reset/);
    await assert.rejects(() => readSlotUsage(), /sql tagged-template is required/);
    await assert.rejects(() => readSlotUsage(fakeSql(), { concurrency: 0 }), /concurrency must be an integer/);
  });
});

describe('getQueueStats — slots next to the counts, not checked when unreadable', () => {
  it('control: the counts and the slot read both answer → slots is the classified read', async () => {
    const sql = fakeSql({ slots: () => [row({ seeded: 2, live: 2, oldest_beat_s: 14, due: 3 })] });
    const s = await getQueueStats(sql, { concurrency: 2 });
    assert.deepEqual([s.queued, s.running, s.oldest_queued_age_s], [3, 2, 120]);
    assert.equal(s.slots.checked, true);
    assert.deepEqual(
      [s.slots.state, s.slots.cap, s.slots.held, s.slots.oldest_heartbeat_age_s, s.slots.deferred_at_cap],
      ['at_cap', 2, 2, 14, 3],
    );
    assert.equal(s.slots.summary, store.describeSlotUsage(s.slots), 'one sentence, one definition');
  });

  it('control (dead): a slot silent past the window reads dead_worker through getQueueStats too', async () => {
    const s = await getQueueStats(fakeSql({ slots: () => [row({ live: 1, dead: 1, oldest_beat_s: 300 })] }), { concurrency: 2 });
    assert.equal(s.slots.state, 'dead_worker');
    assert.equal(s.slots.dead_worker_slots, 1);
  });

  it('an unreadable slot read is NOT CHECKED with a reason; the counts are unaffected', async () => {
    for (const [label, slots, reason] of [
      ['throws', () => { throw new Error('connection reset'); }, /^not checked: connection reset$/],
      ['table missing', () => { throw new Error('relation "scan_slots" does not exist'); }, /^not checked: the scan_slots table does not exist yet/],
      ['no row', () => [], /^not checked: the slot read returned no row$/],
      ['malformed', () => [row({ seeded: 'x' })], /^not checked: malformed seeded/],
      ['connection string', () => { throw new Error('connect ECONNREFUSED postgres://gt:hunter2@10.0.1.1:5432/gt'); }, /<url>/], // gluecron:allow-secret
    ]) {
      const s = await getQueueStats(fakeSql({ slots }), { concurrency: 2 });
      assert.deepEqual([s.queued, s.running], [3, 2], `${label}: counts still read`);
      assert.equal(s.slots.checked, false, label);
      assert.match(s.slots.reason, reason, label);
      assert.doesNotMatch(s.slots.reason, /hunter2/, label);
      for (const k of ['held', 'live', 'cap', 'state', 'deferred_at_cap', 'dead_worker_slots', 'oldest_heartbeat_age_s']) {
        assert.equal(k in s.slots, false, `${label}: no ${k} is invented for a read that did not happen`);
      }
    }
  });

  it('the counts failing still throws (as before); a bad cap is a not-checked slot read, not a crash', async () => {
    await assert.rejects(() => getQueueStats(fakeSql({ counts: () => { throw new Error('counts down'); } })), /counts down/);
    const s = await getQueueStats(fakeSql(), { concurrency: 999 });
    assert.equal(s.slots.checked, false);
    assert.match(s.slots.reason, /concurrency must be an integer/);
  });
});

describe('GET /api/status — queue.slots is on the wire', () => {
  const saved = process.env.GATETEST_SCAN_CONCURRENCY;
  afterEach(() => {
    if (saved === undefined) delete process.env.GATETEST_SCAN_CONCURRENCY;
    else process.env.GATETEST_SCAN_CONCURRENCY = saved;
  });

  function status(sql, { dbThrows = false } = {}) {
    delete process.env.GATETEST_SCAN_CONCURRENCY; // the default cap, pinned
    const { GET } = loadTsRoute('app/api/status/route.ts', {
      'next/server': { NextResponse: { json: (body, init) => ({ status: (init && init.status) || 200, body }) } },
      '@/app/lib/admin-auth': { isAdminRequestAsync: () => true },
      '@/app/lib/admin-signin-posture': { adminSigninPosture: () => ({ emails: false, usernames: false, password: false, note: 'fixture' }) },
      '@/app/lib/scan-worker': { isAuthorisedTick: () => true },
      '@/app/lib/platform-health-read': loadHealthReader(),
      '@/app/lib/db': { getDb: () => { if (dbThrows) throw new Error('DATABASE_URL is not set.'); return sql; } },
    });
    return GET({ url: 'https://gatetest.example/api/status', headers: { get: () => null } });
  }

  it('control (at the cap): 2 of 2 held by live workers, oldest heartbeat, deferred work — busy, not dead', async () => {
    const res = await status(fakeSql({ slots: () => [row({ seeded: 2, live: 2, oldest_beat_s: 40, due: 4 })] }));
    const { slots } = res.body.queue;
    assert.deepEqual([slots.checked, slots.state, slots.cap, slots.held, slots.dead_worker_slots], [true, 'at_cap', 2, 2, 0]);
    assert.equal(slots.oldest_heartbeat_age_s, 40);
    assert.equal(slots.deferred_at_cap, 4);
    assert.match(slots.summary, /at the cap, busy/);
    assert.equal(res.body.queue.running, 2, 'the counts sit beside it');
  });

  it('control (dead worker): a slot held by a silent worker reads dead_worker with its heartbeat age', async () => {
    const res = await status(fakeSql({ slots: () => [row({ live: 1, dead: 1, oldest_beat_s: 400, due: 0 })] }));
    const { slots } = res.body.queue;
    assert.deepEqual([slots.state, slots.dead_worker_slots, slots.oldest_heartbeat_age_s], ['dead_worker', 1, 400]);
    assert.match(slots.summary, /held by a dead worker/);
  });

  it('an unreadable slot read is "not checked" on the wire, with the counts intact', async () => {
    const res = await status(fakeSql({ slots: () => { throw new Error('relation "scan_slots" does not exist'); } }));
    assert.equal(res.body.queue.slots.checked, false);
    assert.match(res.body.queue.slots.reason, /^not checked:/);
    assert.equal(res.body.queue.queued, 3);
    assert.equal('held' in res.body.queue.slots, false);
  });

  it('the whole queue read failing says the slots were not checked too — they are never silently absent', async () => {
    const res = await status(fakeSql({ counts: () => { throw new Error('connection reset'); } }));
    assert.equal(res.body.queue.error, 'queue stats unavailable', 'the public status body carries the authored sentence; the exception goes to the log');
    assert.deepEqual(res.body.queue.slots, { checked: false, reason: 'not checked: the queue read failed' });
    const noDb = await status(null, { dbThrows: true });
    assert.equal(noDb.body.queue.slots.checked, false);
    assert.equal(noDb.body.queue.error, 'queue stats unavailable', 'no environment variable name in the public status body');
  });
});

