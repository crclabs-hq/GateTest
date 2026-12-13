'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  SCAN_QUEUE_NOTIFY_CHANNEL,
  MAX_NOTIFY_PAYLOAD_BYTES,
  isValidPgChannel,
  serializeNotifyPayload,
  notifyScanQueueReady,
  createScanQueueListener,
} = require('../src/core/scan-queue-notify');
const { createLongLivedScanWorker } = require('../src/core/long-lived-scan-worker');
const store = require('../website/app/lib/scan-queue-store');

const SHA = 'a'.repeat(40);
const defer = () => { let resolve; let reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };
const awaitWithin = (promise, ms, label) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
  Promise.resolve(promise).then(
    (v) => { clearTimeout(timer); resolve(v); },
    (e) => { clearTimeout(timer); reject(e); },
  );
});

function createFakePgBus() {
  const clients = [];
  const listeners = new Set();
  const factory = ({ failConnectOnce = false } = {}) => {
    let connectFailuresLeft = failConnectOnce ? 1 : 0;
    return () => {
      const ee = new EventEmitter();
      const entry = { ee, queries: [], connected: false, ended: false };
      ee.connect = async () => {
        if (connectFailuresLeft > 0) {
          connectFailuresLeft -= 1;
          throw new Error('ECONNREFUSED 127.0.0.1:5432');
        }
        entry.connected = true;
      };
      ee.query = async (text) => {
        entry.queries.push(text);
        if (text.startsWith('LISTEN ')) listeners.add(entry);
        if (text.startsWith('UNLISTEN ')) listeners.delete(entry);
        return { rows: [] };
      };
      ee.end = async () => {
        entry.ended = true;
        entry.connected = false;
        listeners.delete(entry);
      };
      clients.push(entry);
      return ee;
    };
  };
  const emitNotify = (channel, payload) => {
    for (const c of [...listeners]) {
      if (c.connected && !c.ended) c.ee.emit('notification', { channel, payload });
    }
  };
  return { clients, listeners, factory, emitNotify };
}

describe('[GT-F.120] PG LISTEN/NOTIFY queue wake-up (control pairs)', () => {
  it('exports the closed channel constant and helpers from both src/core and scan-queue-store', () => {
    assert.equal(SCAN_QUEUE_NOTIFY_CHANNEL, 'gatetest_scan_queue_ready');
    assert.equal(store.SCAN_QUEUE_NOTIFY_CHANNEL, SCAN_QUEUE_NOTIFY_CHANNEL);
    assert.equal(store.notifyScanQueueReady, notifyScanQueueReady);
    assert.equal(typeof store.createScanQueueListener, 'function');
    assert.equal(typeof createScanQueueListener, 'function');
    assert.equal(createScanQueueListener({ connectionString: 'postgres://localhost/db' }).ok, false, 'core listener requires explicit clientFactory (no bare pg require in published npm package)');
    assert.equal(isValidPgChannel(SCAN_QUEUE_NOTIFY_CHANNEL), true);
  });

  it('Positive Control 1: NOTIFY wakes an idling worker in <100ms despite pollMinMs=5000', async () => {
    const bus = createFakePgBus();
    const listener = createScanQueueListener({ clientFactory: bus.factory() });
    const started = await listener.start();
    assert.deepEqual([started.ok, started.connected, started.status], [true, true, 'CONNECTED']);

    const queue = [];
    const idleHit = defer();
    const completed = defer();
    let claims = 0;

    const worker = createLongLivedScanWorker({
      workerId: 'w-notify-fast',
      pollMinMs: 5000,
      pollMaxMs: 10000,
      wakeSource: listener,
      claimNextJob: async () => {
        claims += 1;
        const next = queue.shift() || null;
        if (!next && claims === 1) idleHit.resolve();
        return next;
      },
      executeJob: async (job) => ({ ok: true, id: job.id }),
      completeJob: async (id, res) => { completed.resolve({ id, res, at: Date.now() }); },
    });

    const run = worker.start();
    await idleHit.promise;
    // Let worker enter its 5000ms idle sleep before enqueueing.
    await new Promise((r) => setTimeout(r, 15));

    const sqlCalls = [];
    const fakeSql = async (strings, ...values) => {
      const text = strings.join('?');
      sqlCalls.push({ text, values });
      if (/SELECT pg_notify/i.test(text)) {
        bus.emitNotify(values[0], values[1]);
        return [{ pg_notify: '' }];
      }
      queue.push({ id: 42 });
      return [{ id: 42, superseded: 0, superseded_ids: [] }];
    };

    const t0 = Date.now();
    const enq = await store.enqueueScan({
      eventId: 'evt-wake-1',
      repository: 'acme/api',
      sha: SHA,
      notify: true,
      sql: fakeSql,
    });
    const done = await awaitWithin(completed.promise, 1000, 'notify-woken job');
    const elapsedMs = done.at - t0;

    assert.equal(enq.duplicate, false);
    assert.equal(enq.id, 42);
    assert.equal(enq.notified, true);
    assert.equal(sqlCalls.length, 2, 'INSERT committed first, then standalone pg_notify');
    assert.match(sqlCalls[0].text, /INSERT INTO scan_queue/i);
    assert.match(sqlCalls[1].text, /SELECT pg_notify/i);
    assert.equal(sqlCalls[1].values[0], SCAN_QUEUE_NOTIFY_CHANNEL);
    assert.equal(done.id, 42);
    assert.ok(elapsedMs < 100, `expected NOTIFY wake < 100ms (pollMinMs=5000), got ${elapsedMs}ms`);
    assert.ok(worker.getWakeStats().wakes >= 1);

    await worker.stop();
    await run;
    const closed = await listener.close();
    assert.equal(closed.closed, true);
    assert.equal(worker.getWakeStats().subscribed, false);
    assert.ok(bus.clients[0].queries.includes(`UNLISTEN "${SCAN_QUEUE_NOTIFY_CHANNEL}"`));
    assert.equal(bus.clients[0].ended, true);
  });

  it('Positive Control 2: NOTIFY arriving during an empty claim is never lost (zero 5s stall)', async () => {
    const queue = [];
    const claimStarted = defer();
    const releaseClaim = defer();
    const done = defer();
    let calls = 0;

    const worker = createLongLivedScanWorker({
      workerId: 'w-race',
      pollMinMs: 5000,
      pollMaxMs: 10000,
      claimNextJob: async () => {
        calls += 1;
        if (calls === 1) {
          claimStarted.resolve();
          await releaseClaim.promise;
          return null;
        }
        return queue.shift() || null;
      },
      executeJob: async (job) => job.id,
      completeJob: async (id) => { done.resolve({ id, at: Date.now() }); },
    });

    const run = worker.start();
    await claimStarted.promise;
    const t0 = Date.now();
    queue.push({ id: 'j-race' });
    worker.triggerWake();
    releaseClaim.resolve();

    const finished = await awaitWithin(done.promise, 1000, 'race-woken job');
    assert.equal(finished.id, 'j-race');
    assert.ok(finished.at - t0 < 100, `expected immediate re-claim < 100ms, got ${finished.at - t0}ms`);
    await worker.stop();
    await run;
  });

  it('Negative Control 1: failing NOTIFY never fails enqueue, duplicates skip NOTIFY, and worker drains via poll fallback', async () => {
    const warnings = [];
    const fakeSql = async (strings) => {
      const text = strings.join('?');
      if (/SELECT pg_notify/i.test(text)) throw new Error('postgres://user:secret@db.local:5432/app reset');
      return [{ id: 77, superseded: 0, superseded_ids: [] }];
    };
    const enq = await store.enqueueScan({
      eventId: 'evt-notify-fail',
      repository: 'acme/app',
      sha: SHA,
      notify: { logger: { warn: (m) => warnings.push(m) } },
      sql: fakeSql,
    });
    assert.equal(enq.duplicate, false);
    assert.equal(enq.id, 77);
    assert.equal(enq.notified, false);
    assert.match(enq.notifyReason, /<url>/, 'connection URLs must be redacted from notify errors');
    assert.doesNotMatch(enq.notifyReason, /secret/);
    assert.equal(warnings.length, 1);

    // Duplicate enqueue (ON CONFLICT DO NOTHING) must NOT invoke pg_notify.
    let dupSqlCalls = 0;
    const dupSql = async () => { dupSqlCalls += 1; return []; };
    const dup = await store.enqueueScan({
      eventId: 'evt-notify-fail',
      repository: 'acme/app',
      sha: SHA,
      notify: true,
      sql: dupSql,
    });
    assert.deepEqual(dup, { duplicate: true, id: null, superseded: 0, supersededIds: [] });
    assert.equal(dupSqlCalls, 1, 'dedup no-op must never emit pg_notify');

    // Broken listener degrades cleanly: worker still drains on its poll fallback.
    const brokenListener = createScanQueueListener({
      clientFactory: () => ({ connect: async () => { throw new Error('pg down'); }, query: async () => {}, end: async () => {} }),
      reconnectMinMs: 20,
      reconnectMaxMs: 40,
    });
    const startRes = await brokenListener.start();
    assert.equal(startRes.ok, false);

    const queue = [];
    const done = defer();
    const worker = createLongLivedScanWorker({
      workerId: 'w-fallback',
      pollMinMs: 15,
      pollMaxMs: 30,
      wakeSource: brokenListener,
      claimNextJob: async () => queue.shift() || null,
      executeJob: async (job) => job.id,
      completeJob: async (id) => { done.resolve(id); },
    });
    const run = worker.start();
    await new Promise((r) => setTimeout(r, 20));
    queue.push({ id: 'j-poll-fallback' });
    assert.equal(await awaitWithin(done.promise, 1000, 'poll-fallback job'), 'j-poll-fallback');
    await worker.stop();
    await run;
    await brokenListener.close();
  });

  it('Negative Control 2: invalid channel names fail closed with zero SQL queries or clients', async () => {
    const badChannels = [
      '', 'UpperCase', '1digit_start', 'has-hyphen', 'bad; DROP TABLE scan_queue;',
      'space channel', 'a'.repeat(64), null, 123, {},
    ];
    let sqlCalls = 0;
    const sql = async () => { sqlCalls += 1; return []; };
    let factoryCalls = 0;
    const clientFactory = () => { factoryCalls += 1; return {}; };

    for (const ch of badChannels) {
      assert.equal(isValidPgChannel(ch), false);
      const nRes = await notifyScanQueueReady({ id: 1 }, { sql, channel: ch, silent: true });
      assert.equal(nRes.ok, false);
      assert.equal(nRes.notified, false);
      assert.equal(nRes.channel, null);
      assert.match(nRes.reason, /invalid notification channel/i);

      const listener = createScanQueueListener({ clientFactory, channel: ch });
      assert.equal(listener.ok, false);
      assert.equal(listener.getState().status, 'NOT CHECKED');
      const sRes = await listener.start();
      assert.equal(sRes.ok, false);
      assert.equal(sRes.status, 'NOT CHECKED');
      await listener.close();
    }
    assert.equal(sqlCalls, 0);
    assert.equal(factoryCalls, 0);
  });

  it('Reconnect Control: client disconnect triggers bounded exponential backoff and resumes LISTEN', async () => {
    const bus = createFakePgBus();
    const sleeps = [];
    const reconnected = defer();
    const wakes = [];
    let factoryIdx = 0;

    const listener = createScanQueueListener({
      clientFactory: () => {
        factoryIdx += 1;
        // 1st client connects, 2nd fails once to prove exponential backoff, 3rd reconnects.
        const failOnce = factoryIdx === 2;
        return bus.factory({ failConnectOnce: failOnce })();
      },
      reconnectMinMs: 25,
      reconnectMaxMs: 60,
      sleep: async (ms) => {
        sleeps.push(ms);
        await new Promise((r) => setTimeout(r, 5));
      },
      onWake: (ev) => {
        wakes.push(ev);
        if (ev.parsedPayload && ev.parsedPayload.id === 99) reconnected.resolve();
      },
    });

    assert.equal((await listener.start()).connected, true);
    // Simulate unexpected disconnect on the first client.
    bus.clients[0].ee.emit('error', new Error('connection terminated unexpectedly'));
    // Wait until client #3 connects and listens.
    for (let i = 0; i < 40 && listener.getState().metrics.reconnects < 1; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(listener.getState().connected, true);
    assert.equal(listener.getState().metrics.disconnects, 1);
    assert.equal(listener.getState().metrics.reconnects, 1);
    assert.deepEqual(sleeps, [25, 50], 'exponential backoff 25 -> 50 bounded by reconnectMaxMs=60');

    bus.emitNotify(SCAN_QUEUE_NOTIFY_CHANNEL, JSON.stringify({ id: 99 }));
    await reconnected.promise;
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0].parsedPayload.id, 99);

    const closed = await listener.close();
    assert.equal(closed.closed, true);
    assert.equal(bus.clients[2].ended, true);
  });

  it('Env Switch Control: omitted notify respects GATETEST_SCAN_QUEUE_NOTIFY=1 while explicit notify:false opts out', async () => {
    const makeSpy = () => {
      const calls = [];
      const sql = async (strings, ...values) => {
        const text = strings.join('?');
        calls.push({ text, values });
        return /SELECT pg_notify/i.test(text) ? [{ pg_notify: '' }] : [{ id: 12, superseded: 0, superseded_ids: [] }];
      };
      return { sql, calls };
    };
    const on = makeSpy();
    const resOn = await store.enqueueScan({ eventId: 'env-1', repository: 'acme/a', sha: SHA, env: { GATETEST_SCAN_QUEUE_NOTIFY: '1' }, sql: on.sql });
    assert.deepEqual([resOn.duplicate, resOn.notified, on.calls.length], [false, true, 2]);
    assert.match(on.calls[1].text, /SELECT pg_notify/i);

    const off = makeSpy();
    const resOff = await store.enqueueScan({ eventId: 'env-2', repository: 'acme/a', sha: SHA, env: {}, sql: off.sql });
    assert.deepEqual([resOff.duplicate, 'notified' in resOff, off.calls.length], [false, false, 1]);

    const optOut = makeSpy();
    const resOptOut = await store.enqueueScan({ eventId: 'env-3', repository: 'acme/a', sha: SHA, notify: false, env: { GATETEST_SCAN_QUEUE_NOTIFY: '1' }, sql: optOut.sql });
    assert.deepEqual([resOptOut.duplicate, 'notified' in resOptOut, optOut.calls.length], [false, false, 1]);
  });

  it('Teardown & Lifecycle Control: late disposed-client error never crashes, stale end() rejection never corrupts live connected state, and concurrent close() disposes in-flight connect', async () => {
    let idx = 0;
    const endGate = defer();
    const firstClient = new EventEmitter();
    firstClient.connect = async () => {};
    firstClient.query = async () => ({ rows: [] });
    firstClient.end = async () => { await endGate.promise; throw new Error('late socket close error'); };
    const secondClient = new EventEmitter();
    secondClient.connect = async () => {};
    secondClient.query = async () => ({ rows: [] });
    secondClient.end = async () => {};

    const listener = createScanQueueListener({
      channel: 'user', // reserved PG keyword must be quoted in LISTEN/UNLISTEN
      clientFactory: () => { idx += 1; return idx === 1 ? firstClient : secondClient; },
      reconnectMinMs: 10,
      reconnectMaxMs: 20,
      sleep: async () => new Promise((r) => setTimeout(r, 5)),
    });
    const queries = [];
    const origQuery = secondClient.query;
    secondClient.query = async (q) => { queries.push(q); return origQuery(q); };

    assert.equal((await listener.start()).connected, true);
    firstClient.emit('error', new Error('dropped'));
    for (let i = 0; i < 40 && !listener.getState().connected; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(listener.getState().connected, true);
    assert.ok(queries.includes('LISTEN "user"'));
    // Late rejection from firstClient.end() and late 'error' event on disposed firstClient must not crash or corrupt live state.
    endGate.resolve();
    await new Promise((r) => setTimeout(r, 15));
    assert.doesNotThrow(() => firstClient.emit('error', new Error('late post-end error')));
    assert.equal(listener.getState().connected, true);
    await listener.close();
    assert.ok(queries.includes('UNLISTEN "user"'));

    // In-flight connect() aborted promptly by concurrent close() calls, keeping status CLOSED.
    const stuckConnect = defer();
    const stuckClient = new EventEmitter();
    stuckClient.ended = false;
    stuckClient.connect = async () => stuckConnect.promise;
    stuckClient.query = async () => ({ rows: [] });
    stuckClient.end = async () => { stuckClient.ended = true; };
    const l2 = createScanQueueListener({ clientFactory: () => stuckClient, connectTimeoutMs: 5000 });
    const startP = l2.start();
    const [c1, c2] = await Promise.all([l2.close(), l2.close()]);
    assert.deepEqual([c1.closed, c2.closed, stuckClient.ended, l2.getState().status], [true, true, true, 'CLOSED']);
    stuckConnect.reject(new Error('aborted'));
    await startP;
    assert.equal(l2.getState().status, 'CLOSED');
  });

  it('Notify Timeout & UTF-8 Truncation Control: hung pg_notify times out cleanly and >1024B UTF-8 payloads stay valid and bounded', async () => {
    const hung = defer();
    const hungSql = () => hung.promise;
    const res = await awaitWithin(notifyScanQueueReady({ id: 5 }, { sql: hungSql, timeoutMs: 25, silent: true }), 1000, 'notify timeout');
    assert.deepEqual([res.ok, res.notified], [false, false]);
    assert.match(res.reason, /timed out/i);
    // Rejecting the abandoned promise after timeout must not cause an unhandled rejection.
    hung.reject(new Error('late timeout failure'));
    await new Promise((r) => setTimeout(r, 10));

    const longUtf8 = 'é'.repeat(900); // 1800 UTF-8 bytes
    const truncatedStr = serializeNotifyPayload(longUtf8);
    assert.ok(Buffer.byteLength(truncatedStr, 'utf8') <= MAX_NOTIFY_PAYLOAD_BYTES);
    assert.ok(!truncatedStr.includes('\uFFFD'), 'truncated UTF-8 must not end with replacement character');

    const bigObj = serializeNotifyPayload({ id: 88, blob: 'x'.repeat(2000) });
    assert.ok(Buffer.byteLength(bigObj, 'utf8') <= MAX_NOTIFY_PAYLOAD_BYTES);
    assert.deepEqual(JSON.parse(bigObj), { id: 88, truncated: true });
  });
});
