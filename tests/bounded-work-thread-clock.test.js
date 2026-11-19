'use strict';

// Control pair for tests/helpers/bounded-work.js, part four: the clock charges the work's own thread, not
// the whole process. The merge gate failed linear code on 2026-11-17 (ssrf-guard-clause x26.7 and x29.1,
// forensic-stub-outcome x23.6, limit x22.6) because process CPU also counts V8's helper threads (parallel
// GC, background compilation), which only the large size pays for and which grow under load.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { Worker } = require('node:worker_threads');
const { cpuClock, CLOCK_KIND } = require('./helpers/bounded-work');

const BURN_MS = 150;

// A second thread burns BURN_MS of its own CPU while this thread blocks in Atomics.wait (which costs no CPU).
// Returns the CPU each clock charged across exactly that interval.
async function chargedWhileAnotherThreadBurns() {
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const cpu = () => { const u = process.threadCpuUsage ? process.threadCpuUsage() : process.cpuUsage(); return (u.user + u.system) / 1000; };
    parentPort.on('message', () => {
      const end = cpu() + workerData.burnMs;
      while (cpu() < end);
      Atomics.store(workerData.flag, 0, 1);
      Atomics.notify(workerData.flag, 0);
    });
    parentPort.postMessage('ready');
  `, { eval: true, workerData: { flag, burnMs: BURN_MS } });
  try {
    await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
    const p0 = process.cpuUsage();
    const t0 = cpuClock();
    worker.postMessage('go');
    const waited = Atomics.wait(flag, 0, 0, 60000);
    const helper = cpuClock() - t0;
    const pd = process.cpuUsage(p0);
    return { waited, helper, processMs: (pd.user + pd.system) / 1000 };
  } finally {
    await worker.terminate();
  }
}

describe('bounded-work: the clock is the work thread\'s CPU', () => {
  it('uses the per-thread clock wherever the runtime has one', () => {
    assert.strictEqual(CLOCK_KIND, typeof process.threadCpuUsage === 'function' ? 'thread' : 'process');
  });

  it('CONTROL: CPU burnt on another thread of this process is not charged to the measured work (the process clock charges it)', async (t) => {
    const r = await chargedWhileAnotherThreadBurns();
    assert.strictEqual(r.waited, 'ok', 'the other thread finished its burn inside the wait');
    // The control half: the burn is real and the process clock sees it.
    assert.ok(r.processMs >= BURN_MS * 0.8, `process clock charged ${r.processMs.toFixed(1)} ms for a ${BURN_MS} ms burn on another thread`);
    if (CLOCK_KIND === 'process') {
      t.diagnostic('not checked: this runtime has no process.threadCpuUsage, so the helper falls back to the process clock');
      return;
    }
    assert.ok(r.helper < BURN_MS * 0.2, `the helper's clock charged ${r.helper.toFixed(1)} ms of another thread's ${BURN_MS} ms burn`);
  });
});
