'use strict';

/**
 * A scan can never take down the web process (measured 2026-11-22: 61 aborts in 24 h, every scan in
 * flight lost each time). Pinned, each with its control:
 *   A. an engine that runs out of memory ends its own child process (a thread limit cannot promise it: a
 *      large single allocation aborts the whole process on this Node); the dispatcher answers NOT CHECKED with
 *      the authored reason and does NOT run the same files on the web process's heap (the old
 *      runTier fallback); the other lane's scan completes; the queue treats it as terminal (no
 *      retry into the same wall). Control: a child that dies for another reason keeps the
 *      fallback, and a normal scan is unchanged.
 *   B. the sum of the limits fits the unit's MemoryMax, from the one set of constants, and the unit
 *      file says the same numbers.
 *   C. changed-lines' diff trace is bounded in bytes.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const lib = (f) => path.resolve(__dirname, '..', 'website', 'app', 'lib', f);
const budget = require(lib('scan-memory-budget.js'));
const runner = require(lib('cli-engine-runner.js'));
const { scanConcurrency, SCAN_CONCURRENCY_DEFAULT, isTerminalScanResult } = require(lib('scan-queue-store.js'));
const { changedLines, ALL, TRACE_MAX_BYTES } = require(lib('changed-lines.js'));
const { makeTempDir } = require('./helpers/tmp-dir');
const { loadTsTree } = require('./helpers/load-ts-tree');

const SMALL = [{ path: 'package.json', content: '{"name":"x","version":"1.0.0"}\n' }, { path: 'index.js', content: 'module.exports = 1;\n' }];

/** Stand-in engine children (the real one is website/app/lib/engine-child.js; same IPC protocol). */
const HEAD = "process.on('disconnect', () => process.exit(1));\n";
const FAKE = `${HEAD}process.once('message', (data) => {
  if (data.fileContents[0].path === 'oom') { const a = 'y'.repeat(100e6).split(''); process.stdout.write(String(a.length)); }
  if (data.fileContents[0].path === 'killed') process.kill(process.pid, 'SIGKILL');
  process.send({ type: 'done', result: { modules: [{ name: 'm', status: 'passed', checks: 1, issues: 0, duration: 1 }], totalIssues: 0, duration: 1, engine: 'cli', engineMeta: { lane: data.fileContents[0].path } } }, undefined, undefined, () => process.exit(0));
});
process.send({ type: 'ready' });
`;

async function withFakeChild(source, fn) {
  const dir = makeTempDir('gt-oom-fake-');
  fs.mkdirSync(path.join(dir, 'app', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app', 'lib', 'engine-child.js'), source);
  const real = fs.existsSync;
  const script = runner.resolveEngineChildScript();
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

/** Runs a worker THREAD with a 64 MB limit doing one allocation shape, in a child so this runner survives. */
function workerThreadShape(shape) {
  const src = `const { Worker, isMainThread, workerData } = require('worker_threads');
if (isMainThread) {
  const w = new Worker(__filename, { workerData: { shape: ${JSON.stringify(shape)} }, resourceLimits: { maxOldGenerationSizeMb: 64 } });
  w.on('error', (e) => console.log('WORKER-ERROR ' + e.code));
  w.on('exit', () => console.log('PARENT-ALIVE'));
} else {
  // One large allocation overshoots the 64 MB limit without being stopped; the next collection is fatal. The churn
  // after it makes that collection certain, so the outcome does not depend on timing.
  const churn = () => { const t = []; for (let i = 0; i < 2e6; i += 1) t.push({ i }); return t.length; };
  if (workerData.shape === 'split') { const a = 'y'.repeat(100e6).split(''); console.log(a.length); churn(); }
  if (workerData.shape === 'objects') { const k = []; for (let i = 0; i < 3e6; i += 1) k.push({ a: i, b: 'k' + i, c: [i] }); }
}`;
  const dir = makeTempDir('gt-oom-shape-');
  const file = path.join(dir, 'shape.js');
  fs.writeFileSync(file, src);
  const r = spawnSync(process.execPath, ['--max-old-space-size=256', file], { encoding: 'utf8', timeout: 90000 });
  return { status: r.status, signal: r.signal, out: r.stdout, err: r.stderr };
}

describe('A: an engine out of memory ends its own process, never the web process', () => {
  it('why a thread limit is not enough: on this Node, a large allocation aborts the PARENT of a limited worker thread', () => {
    for (const shape of ['split']) {
      const r = workerThreadShape(shape);
      assert.ok(r.status === 134 || r.signal === 'SIGABRT', `${shape}: the whole process aborted (status ${r.status}, signal ${r.signal})`);
      assert.match(r.err, /heap out of memory|Reached heap limit/);
    }
    const control = workerThreadShape('objects');
    assert.strictEqual(control.status, 0, 'control: a plain allocation loop ends only the worker');
    assert.match(control.out, /ERR_WORKER_OUT_OF_MEMORY/);
    assert.match(control.out, /PARENT-ALIVE/);
  });

  it('the same shape in a child process: the parent survives; NOT CHECKED with the authored reason; the other lane completes', async () => {
    await withFakeChild(FAKE, async () => {
      const [oom, fine] = await quiet(() => Promise.all([dispatch.runEngineForTier(job('oom')), dispatch.runEngineForTier(job('fine'))]));
      assert.strictEqual(oom.engineUsed, 'cli', 'not the in-memory runTier on the web heap');
      assert.deepStrictEqual(oom.modules, []);
      assert.strictEqual(oom.engineMeta.outOfMemory, true);
      assert.strictEqual(oom.engineMeta.gateStatus, 'NOT_CHECKED');
      assert.strictEqual(oom.engineMeta.notCheckedReason, budget.OUT_OF_MEMORY_NOT_CHECKED);
      assert.strictEqual(oom.engineMeta.error, budget.OUT_OF_MEMORY_REASON);
      assert.match(budget.OUT_OF_MEMORY_REASON, /not a finding in your code/);
      assert.strictEqual(fine.engineUsed, 'cli', 'control: the other lane ran in its own child');
      assert.strictEqual(fine.engineMeta.lane, 'fine');
      assert.strictEqual(fine.engineMeta.thread, 'process');
      assert.strictEqual(runner.engineChildCount(), 0, 'no child outlives its scan');
    });
  });

  it('a child SIGKILLed mid-scan is a lost worker, not an out-of-memory (control)', async () => {
    await withFakeChild(FAKE, async () => {
      await assert.rejects(quiet(() => runner.runFullEngineInChild({ fileContents: [{ path: 'killed', content: 'x' }] })), (e) => /SIGKILL/.test(e.threadKilled) && e.threadOutOfMemory === undefined);
      const res = await quiet(() => dispatch.runEngineForTier(job('killed')));
      assert.strictEqual(res.engineUsed, 'runTier', 'the existing lost-worker path');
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

  it('the exit classifier: abort with the V8 banner is out of memory; abort without it, SIGKILL and exit 1 are not', () => {
    assert.strictEqual(runner.isOutOfMemoryExit(134, null, 'FATAL ERROR: Reached heap limit Allocation failed'), true);
    assert.strictEqual(runner.isOutOfMemoryExit(null, 'SIGABRT', '<--- Last few GCs --->\nFATAL ERROR: Ineffective mark-compacts near heap limit'), true);
    assert.strictEqual(runner.isOutOfMemoryExit(134, null, 'assertion failed'), false);
    assert.strictEqual(runner.isOutOfMemoryExit(null, 'SIGKILL', 'Reached heap limit'), false);
    assert.strictEqual(runner.isOutOfMemoryExit(1, null, 'Reached heap limit'), false);
  });
});

describe('the child is isolated: environment and lifetime', () => {
  const { RESERVED } = require(lib('secrets/reserved.js'));
  const secretNames = Object.keys(RESERVED).filter((n) => !['PATH', 'NODE_ENV', 'HOME'].includes(n))
    .concat(['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'GITHUB_TOKEN', 'GATETEST_GITHUB_TOKEN', 'MERJAX_API_TOKEN', 'CRON_SECRET', 'RESEND_API_KEY', 'TALLRIG_API_KEY', 'GATETEST_API_KEY', 'SENTRY_AUTH_TOKEN', 'ANTHROPIC_API_KEY']);

  it('carries none of the reserved, payment, git-host or AI key names by default; the AI key only when the tier needs it', () => {
    const env = { PATH: '/usr/bin', NODE_ENV: 'production', NODE_OPTIONS: '--require x', GATETEST_FIX_MODEL: 'm' };
    for (const n of secretNames) env[n] = 'value';
    const out = runner.engineChildEnv(env, false);
    for (const n of secretNames) assert.strictEqual(n in out, false, `${n} must not reach the child`);
    assert.strictEqual('NODE_OPTIONS' in out, false);
    assert.strictEqual(out.PATH, '/usr/bin', 'control: the allowlisted names pass');
    assert.strictEqual(out.GATETEST_FIX_MODEL, 'm');
    assert.strictEqual(out.GATETEST_NO_TELEMETRY, '1');
    const withAi = runner.engineChildEnv(env, true);
    assert.strictEqual(withAi.ANTHROPIC_API_KEY, 'value');
    assert.strictEqual('DATABASE_URL' in withAi, false, 'even then nothing else rides along');
  });

  it('the web process exiting kills its children, and a child whose parent dies exits on its own', async () => {
    const dir = makeTempDir('gt-oom-life-');
    const script = path.join(dir, 'parent.js');
    fs.writeFileSync(script, `const { fork } = require('child_process');
const mode = process.argv[2];
const r = require(${JSON.stringify(lib('cli-engine-runner.js'))});
const hang = ${JSON.stringify("process.send({ type: 'ready' }); setInterval(() => {}, 1000);")};
const file = require('path').join(${JSON.stringify(dir)}, 'hang.js');
require('fs').writeFileSync(file, mode === 'exit' ? hang : require('fs').readFileSync(${JSON.stringify(lib('engine-child.js'))}, 'utf8').replace("require('./cli-engine-runner.js')", "{ runFullEngine() {} }"));
const c = fork(file, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced' });
r.engineChildCount();
globalThis[Symbol.for('gatetest.engine-children')].add(c);
c.once('message', () => {
  console.log('PID ' + c.pid);
  if (mode === 'sigkill') process.kill(process.pid, 'SIGKILL'); else process.exit(0);
});
`);
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (const mode of ['exit', 'sigkill']) {
      const r = spawnSync(process.execPath, [script, mode], { encoding: 'utf8', timeout: 30000 }); if (!/PID/.test(r.stdout)) throw new Error('parent said: ' + r.stdout + r.stderr);
      const pid = Number(/PID (\d+)/.exec(r.stdout)[1]);
      let waited = 0;
      while (alive(pid) && waited < 5000) { await new Promise((res) => setTimeout(res, 100)); waited += 100; }
      assert.strictEqual(alive(pid), false, `${mode}: the engine child must not outlive its parent`);
    }
  });

  it('the real child asks the kernel to kill it first and exits when its channel closes (pinned)', () => {
    const src = fs.readFileSync(lib('engine-child.js'), 'utf8');
    assert.match(src, /oom_score_adj/);
    assert.match(src, /process\.on\('disconnect'/);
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
