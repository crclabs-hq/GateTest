'use strict';

const { describe, it } = require('node:test');
const assert = require('assert/strict');
const { EventEmitter } = require('events');
const { createLongLivedScanWorker, attachShutdownSignals, SHUTDOWN_RELEASE_REASON } = require('../src/core/long-lived-scan-worker');

function createFakeClock(startMs = 1000) {
  let timeMs = startMs;
  const timers = [];
  const log = [];
  const sleep = (ms, signal, kind) => {
    log.push({ ms, kind, at: timeMs });
    if (signal && signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const entry = { due: timeMs + ms, done: false };
      entry.finish = () => {
        if (entry.done) return;
        entry.done = true;
        timers.splice(timers.indexOf(entry), 1);
        resolve();
      };
      timers.push(entry);
      if (signal) signal.addEventListener('abort', entry.finish, { once: true });
    });
  };
  const flush = () => new Promise((r) => setImmediate(r));
  const advance = async (ms) => {
    const target = timeMs + ms;
    for (;;) {
      await flush();
      const next = timers.filter((t) => !t.done && t.due <= target).sort((a, b) => a.due - b.due)[0];
      if (!next) break;
      timeMs = next.due;
      next.finish();
    }
    timeMs = target;
    await flush();
  };
  return { now: () => timeMs, sleep, log, advance, flush };
}

const defer = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

describe('[GT-F.120] long-lived scan worker (control pairs)', () => {
  it('Control 1: bursts 3 jobs with 0ms idle wait, then backs off 250 -> 500 -> 1000ms and resets on new work', async () => {
    const clock = createFakeClock();
    const queue = [{ id: 'j1' }, { id: 'j2' }, { id: 'j3' }];
    const completed = [];
    const worker = createLongLivedScanWorker({
      workerId: 'w-burst',
      claimNextJob: async () => queue.shift() || null,
      executeJob: async (job) => ({ scanned: job.id }),
      completeJob: async (id, res) => { completed.push([id, res.scanned, clock.now()]); },
      sleep: clock.sleep, now: clock.now, pollMinMs: 250, pollMaxMs: 1000,
    });
    const run = worker.start();
    await clock.flush();
    assert.deepEqual(completed, [['j1', 'j1', 1000], ['j2', 'j2', 1000], ['j3', 'j3', 1000]]);
    assert.deepEqual(clock.log.map((e) => e.ms), [250]);
    for (const step of [250, 500, 1000]) await clock.advance(step);
    assert.deepEqual(clock.log.map((e) => e.ms), [250, 500, 1000, 1000]);
    queue.push({ id: 'j4' });
    await clock.advance(1000);
    assert.deepEqual([completed.length, clock.log[clock.log.length - 1].ms], [4, 250]);
    const out = await worker.requestShutdown();
    await run;
    assert.deepEqual(out.metrics, { claimed: 4, completed: 4, failed: 0, released: 0, leaseLost: 0, consecutiveErrors: 0, status: 'PASSED' });
  });

  it('Control 2a (graceful drain): SIGTERM finishes active job within grace and claims 0 further jobs', async () => {
    const clock = createFakeClock();
    const gate = defer();
    const fakeProc = new EventEmitter();
    const queue = [{ id: 'j1' }, { id: 'j2' }];
    const completed = [];
    const released = [];
    let claims = 0;
    let activeSignal = null;
    const worker = createLongLivedScanWorker({
      workerId: 'w-drain',
      claimNextJob: async () => { claims += 1; return queue.shift() || null; },
      executeJob: async (job, ctx) => { activeSignal = ctx.signal; await gate.promise; return { id: job.id }; },
      completeJob: async (id) => { completed.push(id); },
      releaseJob: async (id, reason) => { released.push([id, reason]); },
      sleep: clock.sleep, now: clock.now, shutdownGraceMs: 30000,
    });
    const detach = attachShutdownSignals(worker, fakeProc);
    const run = worker.start();
    await clock.flush();
    fakeProc.emit('SIGTERM');
    assert.equal(worker.getMetrics().status, 'DRAINING');
    await clock.advance(10000);
    assert.equal(activeSignal.aborted, false);
    gate.resolve();
    const out = await run;
    detach();
    assert.deepEqual([claims, completed, released, out.status], [1, ['j1'], [], 'PASSED']);
  });

  it('Control 2b (grace expiry): expired shutdownGraceMs aborts job and calls releaseJob(id, worker_shutdown)', async () => {
    const clock = createFakeClock();
    const stuck = defer();
    const completed = [];
    const failed = [];
    const released = [];
    let aborted = false;
    const worker = createLongLivedScanWorker({
      workerId: 'w-expire',
      claimNextJob: async () => ({ id: 'j-stuck' }),
      executeJob: async (_job, ctx) => { ctx.signal.addEventListener('abort', () => { aborted = true; }); await stuck.promise; return 'late'; },
      completeJob: async (id) => { completed.push(id); },
      failJob: async (id) => { failed.push(id); },
      releaseJob: async (id, reason) => { released.push([id, reason]); },
      sleep: clock.sleep, now: clock.now, shutdownGraceMs: 5000,
    });
    const run = worker.start();
    await clock.flush();
    worker.requestShutdown();
    await clock.advance(5000);
    const out = await run;
    stuck.resolve();
    await clock.flush();
    assert.deepEqual([aborted, released, completed, failed, out.metrics.released], [true, [['j-stuck', SHUTDOWN_RELEASE_REASON]], [], [], 1]);
  });

  it('Control 3: renewLease lost aborts job and skips completeJob; healthy renewLease completes cleanly', async () => {
    const clock = createFakeClock();
    const gate = defer();
    const queue = [{ id: 'j-lost' }, { id: 'j-ok' }];
    const heartbeats = [];
    const completed = [];
    const signals = {};
    let lostCalls = 0;
    const worker = createLongLivedScanWorker({
      workerId: 'w-hb',
      claimNextJob: async () => queue.shift() || null,
      executeJob: async (job, ctx) => {
        signals[job.id] = ctx.signal;
        if (job.id === 'j-lost') { await gate.promise; return 'stale-result'; }
        await clock.sleep(16000, ctx.signal, 'work');
        return 'fresh-result';
      },
      renewLease: async (id, wid) => {
        heartbeats.push([id, wid]);
        if (id === 'j-lost') { lostCalls += 1; return lostCalls === 1 ? { ok: true } : { ok: false, lost: true }; }
        return { ok: true };
      },
      completeJob: async (id, val) => { completed.push([id, val]); },
      sleep: clock.sleep, now: clock.now, heartbeatIntervalMs: 15000,
    });
    const run = worker.start();
    await clock.advance(15000);
    assert.equal(signals['j-lost'].aborted, false);
    await clock.advance(15000);
    assert.equal(signals['j-lost'].aborted, true);
    gate.resolve();
    await clock.advance(16000);
    await worker.requestShutdown();
    const out = await run;
    assert.deepEqual(heartbeats, [['j-lost', 'w-hb'], ['j-lost', 'w-hb'], ['j-ok', 'w-hb']]);
    assert.deepEqual(completed, [['j-ok', 'fresh-result']]);
    assert.deepEqual([out.metrics.leaseLost, out.metrics.completed], [1, 1]);
  });

  it('Control 4: missing callbacks return NOT CHECKED; failing claimNextJob & executeJob fail safely without crashing', async () => {
    const invalid = createLongLivedScanWorker({ workerId: 'w-bad' });
    const notChecked = await invalid.start();
    assert.deepEqual([invalid.getMetrics().status, notChecked.status], ['NOT CHECKED', 'NOT CHECKED']);
    assert.match(notChecked.reason, /claimNextJob/);
    const badBounds = createLongLivedScanWorker({ claimNextJob: async () => null, executeJob: async () => null, pollMinMs: 500, pollMaxMs: 100 });
    assert.equal((await badBounds.start()).status, 'NOT CHECKED');
    const clock = createFakeClock();
    const failed = [];
    let attempt = 0;
    const worker = createLongLivedScanWorker({
      workerId: 'w-err',
      claimNextJob: async () => { attempt += 1; if (attempt <= 2) throw new Error('db_blip'); if (attempt === 3) return { id: 'j-fail' }; throw new Error('db_down'); },
      executeJob: async () => { throw new Error('boom'); },
      failJob: async (id, err) => { failed.push([id, err.message]); },
      sleep: clock.sleep, now: clock.now, pollMinMs: 250, pollMaxMs: 1000,
    });
    const run = worker.start();
    await clock.advance(750);
    const out = await worker.requestShutdown();
    await run;
    assert.deepEqual([failed, out.status, out.metrics.failed], [[['j-fail', 'boom']], 'BLOCKED', 1]);
    assert.ok(out.metrics.consecutiveErrors >= 1);
  });
});
