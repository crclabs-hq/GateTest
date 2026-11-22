'use strict';

/**
 * A scan can never take down the web process (measured 2026-11-22: 61 aborts in 24 h, every scan in
 * flight lost each time). Pinned, each with its control:
 *   A. an engine that runs out of memory ends its own worker; the dispatcher answers NOT CHECKED with
 *      the authored reason and does NOT run the same files on the web process's heap (the old
 *      runTier fallback); the other lane's scan completes; the queue treats it as terminal (no
 *      retry into the same wall). Control: a worker that crashes for another reason keeps the
 *      fallback, and a normal scan is unchanged.
 *   B. the sum of the limits fits the unit's MemoryMax, from the one set of constants, and the unit
 *      file says the same numbers.
 *   C. changed-lines' diff trace is bounded in bytes.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const lib = (f) => path.resolve(__dirname, '..', 'website', 'app', 'lib', f);
const budget = require(lib('scan-memory-budget.js'));
const runner = require(lib('cli-engine-runner.js'));
const { scanConcurrency, SCAN_CONCURRENCY_DEFAULT, isTerminalScanResult } = require(lib('scan-queue-store.js'));
const { changedLines, ALL, TRACE_MAX_BYTES } = require(lib('changed-lines.js'));
const { makeTempDir } = require('./helpers/tmp-dir');
const { loadTsTree } = require('./helpers/load-ts-tree');

const SMALL = [{ path: 'package.json', content: '{"name":"x","version":"1.0.0"}\n' }, { path: 'index.js', content: 'module.exports = 1;\n' }];

/** A stand-in worker: allocates past any small limit when the first file is named "oom", else answers at once. */
const FAKE = `const { parentPort, workerData } = require('worker_threads');
parentPort.postMessage({ type: 'ready' });
if (workerData.fileContents[0].path === 'oom') {
  const keep = [];
  for (let i = 0; i < 3e6; i += 1) keep.push({ a: i, b: 'k' + i, c: [i] });
}
parentPort.postMessage({ type: 'done', result: { modules: [{ name: 'm', status: 'passed', checks: 1, issues: 0, duration: 1 }], totalIssues: 0, duration: 1, engine: 'cli', engineMeta: { lane: workerData.fileContents[0].path } } });
`;
const CRASH = "const { parentPort } = require('worker_threads'); parentPort.postMessage({ type: 'ready' }); process.exit(9);\n";

async function withFakeWorker(source, fn) {
  const dir = makeTempDir('gt-oom-fake-');
  fs.mkdirSync(path.join(dir, 'app', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app', 'lib', 'engine-thread.js'), source);
  const real = fs.existsSync;
  const script = runner.resolveEngineThreadScript();
  const cwd = process.cwd();
  const savedHeap = process.env.GATETEST_ENGINE_WORKER_HEAP_MB;
  fs.existsSync = (p) => (p === script ? false : real(p));
  process.chdir(dir);
  process.env.GATETEST_ENGINE_WORKER_HEAP_MB = '64';
  try { return await fn(); } finally {
    process.chdir(cwd);
    fs.existsSync = real;
    if (savedHeap === undefined) delete process.env.GATETEST_ENGINE_WORKER_HEAP_MB; else process.env.GATETEST_ENGINE_WORKER_HEAP_MB = savedHeap;
  }
}

const dispatch = loadTsTree('app/lib/scan-engine-dispatch.ts');
const job = (first) => ({ tier: 'quick', owner: 'o', repo: 'r', files: [first, 'package.json'], fileContents: [{ path: first, content: 'x\n' }, SMALL[0]] });
const quiet = async (fn) => {
  const e = console.error; const w = console.warn;
  console.error = () => {}; console.warn = () => {};
  try { return await fn(); } finally { console.error = e; console.warn = w; }
};

describe('A: an engine out of memory ends its worker, never the web process', () => {
  it('answers NOT CHECKED with the authored reason; no in-process fallback; the other lane completes', async () => {
    await withFakeWorker(FAKE, async () => {
      const [oom, fine] = await quiet(() => Promise.all([dispatch.runEngineForTier(job('oom')), dispatch.runEngineForTier(job('fine'))]));
      assert.strictEqual(oom.engineUsed, 'cli', 'not the in-memory runTier on the web heap');
      assert.deepStrictEqual(oom.modules, []);
      assert.strictEqual(oom.engineMeta.outOfMemory, true);
      assert.strictEqual(oom.engineMeta.gateStatus, 'NOT_CHECKED');
      assert.strictEqual(oom.engineMeta.notCheckedReason, budget.OUT_OF_MEMORY_NOT_CHECKED);
      assert.strictEqual(oom.engineMeta.error, budget.OUT_OF_MEMORY_REASON);
      assert.match(budget.OUT_OF_MEMORY_REASON, /not a finding in your code/);
      assert.strictEqual(fine.engineUsed, 'cli', 'control: the other lane ran on its worker');
      assert.strictEqual(fine.engineMeta.lane, 'fine');
      assert.strictEqual(fine.modules.length, 1);
    });
  });

  it('control: a worker that crashes for another reason still falls back (unchanged behaviour)', async () => {
    await withFakeWorker(CRASH, async () => {
      const res = await quiet(() => dispatch.runEngineForTier(job('a.js')));
      assert.strictEqual(res.engineUsed, 'runTier');
      assert.strictEqual(res.engineMeta.outOfMemory, undefined);
    });
  });

  it('the queue treats it as terminal: not retried five times into the same wall', () => {
    assert.strictEqual(isTerminalScanResult({ notCheckedReason: budget.OUT_OF_MEMORY_NOT_CHECKED }, budget.OUT_OF_MEMORY_REASON), true);
    assert.strictEqual(isTerminalScanResult({ notCheckedReason: 'git-host:server_error' }, 'worker lost'), false, 'control: a transient reason still retries');
  });

  it('the executor maps the dispatcher answer to a notChecked result', () => {
    const src = fs.readFileSync(lib('scan-executor.ts'), 'utf8');
    assert.match(src, /engineMeta\.outOfMemory !== true/);
    assert.strictEqual((src.match(/outOfMemoryResult\(startTime/g) || []).length, 3, 'defined once, used at the hosted and the gitlab path');
  });
});

describe('B: the sum of the limits fits the unit', () => {
  const unit = fs.readFileSync(path.resolve(__dirname, '..', 'infra', 'systemd', 'gatetest-web.service'), 'utf8');
  const mb = (v) => (/G$/.test(v) ? parseInt(v, 10) * 1024 : parseInt(v, 10));

  it('slots x worker limit + web heap + overhead stays under MemoryMax with the margin', () => {
    assert.strictEqual(SCAN_CONCURRENCY_DEFAULT, 2);
    const worst = budget.worstCaseMb(SCAN_CONCURRENCY_DEFAULT, budget.ENGINE_WORKER_HEAP_MB_DEFAULT);
    assert.ok(worst <= budget.UNIT_MEMORY_MAX_MB * budget.MARGIN_RATIO, `${worst} MB must fit`);
    assert.strictEqual(runner.resolveWorkerHeapMb(undefined, {}), budget.ENGINE_WORKER_HEAP_MB_DEFAULT);
  });

  it('an operator override can never exceed the room at the configured slots', () => {
    for (const slots of [1, 2, 3, 4]) {
      const mx = budget.maxWorkerHeapMb(slots);
      assert.ok(budget.worstCaseMb(slots, mx) <= budget.UNIT_MEMORY_MAX_MB * budget.MARGIN_RATIO, `${slots} slots`);
      const got = runner.resolveWorkerHeapMb(undefined, { GATETEST_ENGINE_WORKER_HEAP_MB: '100000', GATETEST_SCAN_CONCURRENCY: String(slots) });
      assert.strictEqual(got, Math.min(100000, mx));
    }
    assert.strictEqual(runner.resolveWorkerHeapMb(undefined, { GATETEST_ENGINE_WORKER_HEAP_MB: '256' }), 256, 'control: a smaller override is honoured');
    assert.strictEqual(scanConcurrency({}), 2);
  });

  it('the unit file carries the same numbers', () => {
    assert.match(unit, new RegExp(`^Environment=NODE_OPTIONS=--max-old-space-size=${budget.WEB_HEAP_MB}$`, 'm'));
    assert.strictEqual(mb(/^MemoryMax=(\S+)$/m.exec(unit)[1]), budget.UNIT_MEMORY_MAX_MB);
    assert.strictEqual(mb(/^MemoryHigh=(\S+)$/m.exec(unit)[1]), budget.UNIT_MEMORY_HIGH_MB);
    assert.ok(budget.UNIT_MEMORY_HIGH_MB < budget.UNIT_MEMORY_MAX_MB);
  });

  it('the override is catalogued', () => {
    assert.match(fs.readFileSync(lib('env-catalogue.js'), 'utf8'), /GATETEST_ENGINE_WORKER_HEAP_MB/);
  });
});

describe('C: the diff trace is bounded', () => {
  it('a large file with a scattered rewrite is read as wholly changed, not 100 MB of trace', () => {
    const before = Array.from({ length: 20000 }, (_, i) => `line ${i}`).join('\n');
    const after = Array.from({ length: 20000 }, (_, i) => (i % 5 === 0 ? `changed ${i}` : `line ${i}`)).join('\n');
    assert.strictEqual(changedLines(before, after), ALL);
    assert.ok(TRACE_MAX_BYTES <= 32 * 1024 * 1024);
  });
  it('control: a small edit in the same large file is still attributed to its line', () => {
    const before = Array.from({ length: 20000 }, (_, i) => `line ${i}`).join('\n');
    const after = before.replace('line 100\n', 'edited 100\n');
    const got = changedLines(before, after);
    assert.ok(got instanceof Set);
    assert.deepStrictEqual([...got], [101]);
  });
});
