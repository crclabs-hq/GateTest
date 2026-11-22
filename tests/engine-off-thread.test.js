'use strict';

/**
 * The hosted engine runs on a worker thread (ADR-010 interim step), so a scan
 * can no longer hold the web process's event loop. Measured 2026-11-15 on
 * production: a 4,000-file scan held the loop and POST /api/events/push waited
 * 20 s and 60 s (the git host's merge gate times out at 60 s).
 *
 * Pinned here, each positive with its control:
 *   1. The off-thread result equals the in-process result (modules, issues,
 *      check ids, findings), including the trust scopes AsyncLocalStorage
 *      carries only within one thread.
 *   2. onModuleEnd fires once per module, in the parent; a throwing one never
 *      stops the scan.
 *   3. A worker that cannot start runs in-process, loudly, flagged; a worker
 *      that dies mid-run rejects. Neither is a silent pass.
 *   4. The loop stays free: pinned in tests/heavy/engine-off-thread-lag.test.js
 *      (it runs the real engine in-process for a baseline, about 14 s, so it
 *      lives outside the fast suite).
 *   5. process.exitCode, the thread, and the workspace are left clean.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isMainThread } = require('node:worker_threads');

const lib = (f) => path.resolve(__dirname, '..', 'website', 'app', 'lib', f);
const runner = require(lib('cli-engine-runner.js'));
const { runWithTrust, runWithSuppressedCarried } = require('../src/core/trust-context.js');
const { makeTempDir } = require('./helpers/tmp-dir');
const { loadTsTree } = require('./helpers/load-ts-tree');

const { runFullEngine, runFullEngineOffThread, resolveEngineThreadScript, engineThreadCountsPerProcess } = runner;

const SMALL = [
  { path: 'package.json', content: '{"name":"x","version":"1.0.0"}\n' },
  { path: 'index.js', content: 'const k = "AKIAIOSFODNN7EXAMPLE";\nmodule.exports = k;\n' },
  { path: 'lib/a.js', content: 'module.exports = function a(x) { return x + 1; };\n' },
  { path: '.env', content: 'API_KEY=sk_live_abcdefghijklmnopqrstuvwx\n' },
];

/** The comparable part of a result: everything but timings and where it ran. */
function shape(result) {
  return {
    modules: result.modules.map((m) => ({
      name: m.name, status: m.status, checks: m.checks, issues: m.issues,
      details: m.details, skipped: m.skipped, crashed: m.crashed,
    })),
    totalIssues: result.totalIssues,
    findings: (result.findings || []).map((f) => [f.module, f.rule || f.id || f.name, f.file, f.line, f.severity]),
    findingSummary: result.findingSummary,
    rootCause: result.rootCause,
    gateStatus: result.engineMeta.gateStatus,
    deferred: result.engineMeta.deferred,
    trust: result.engineMeta.trust,
  };
}

const base = () => ({ fileContents: SMALL, suite: 'quick', workspaceParent: makeTempDir('gt-offthread-') });

/**
 * Run `fn` with the engine worker script replaced by `source` (a stand-in that wedges, dies or hogs
 * memory): the real script is hidden from the resolver and the stand-in found through the cwd candidate.
 */
async function withFakeWorker(source, fn) {
  const dir = makeTempDir('gt-offthread-fake-');
  fs.mkdirSync(path.join(dir, 'app', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app', 'lib', 'engine-thread.js'), source);
  const real = fs.existsSync;
  const script = resolveEngineThreadScript();
  const cwd = process.cwd();
  fs.existsSync = (p) => (p === script ? false : real(p));
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(cwd);
    fs.existsSync = real;
  }
}

describe('runFullEngineOffThread: same answer as runFullEngine', () => {
  it('modules, issues, check details and findings equal the in-process run', async () => {
    const inProc = await runFullEngine(base());
    const off = await runFullEngineOffThread(base());
    assert.ok(inProc.modules.length > 5, 'control: the fixture runs a real suite');
    assert.ok(inProc.totalIssues > 0, 'control: the fixture raises findings, so equality is not two empty lists');
    assert.deepStrictEqual(shape(off), shape(inProc));
    assert.strictEqual(off.engine, 'cli');
    assert.strictEqual(off.engineMeta.thread, 'worker', 'the result says where it ran');
    assert.strictEqual('thread' in inProc.engineMeta, false, 'control: the in-process result carries no thread field');
    // The result is plain data: it survived the thread boundary without conversion.
    assert.deepStrictEqual(JSON.parse(JSON.stringify(off)), JSON.parse(JSON.stringify({ ...off })));
    assert.doesNotThrow(() => structuredClone(off));
  });

  it('the untrusted scope (async-local state) crosses to the worker as an explicit option', async () => {
    const files = [
      ...SMALL,
      { path: '.gatetestignore', content: 'secrets\n' },
    ];
    const run = (fn) => runWithTrust('untrusted', () => fn({ ...base(), fileContents: files }));
    const inProc = await run(runFullEngine);
    const off = await run(runFullEngineOffThread);
    assert.deepStrictEqual(shape(off), shape(inProc));
    assert.ok(off.engineMeta.trust, 'the run reports its trust record');
    assert.strictEqual(off.engineMeta.trust.mode, inProc.engineMeta.trust.mode);
    const trusted = await runFullEngineOffThread({ ...base(), fileContents: files });
    assert.notStrictEqual(trusted.engineMeta.trust && trusted.engineMeta.trust.mode, off.engineMeta.trust.mode,
      'control: outside the untrusted scope the run is trusted, so the scope was what decided it');
  });

  it('a public-repository job carries the suppressed records, exactly as in-process', async () => {
    const files = [
      { path: 'package.json', content: '{"name":"x","version":"1.0.0"}\n' },
      { path: 'index.js', content: 'const k = "AKIAIOSFODNN7EXAMPLE";\nmodule.exports = k;\n' },
      { path: '.gatetestignore', content: 'secrets\n' },
    ];
    const run = (fn) => runWithSuppressedCarried(() => fn({ ...base(), fileContents: files }));
    const inProc = await run(runFullEngine);
    const off = await run(runFullEngineOffThread);
    const carried = (r) => r.findings.filter((f) => f.carriedSuppressed);
    assert.strictEqual(carried(off).length, carried(inProc).length);
    assert.deepStrictEqual(shape(off), shape(inProc));
    const plain = await runFullEngineOffThread({ ...base(), fileContents: files });
    assert.strictEqual(carried(plain).length, 0, 'control: outside the carrying scope nothing is carried');
  });

  it('an invalid request rejects the way runFullEngine does', async () => {
    await assert.rejects(runFullEngineOffThread({ fileContents: 'nope' }), TypeError);
    await assert.rejects(runFullEngineOffThread({ ...base(), modules: ['noSuchModule'] }), (e) => e instanceof TypeError && /unknown module/.test(e.message));
    const scoped = await runFullEngineOffThread({ ...base(), modules: ['secrets'] });
    assert.deepStrictEqual(scoped.modules.map((m) => m.name), ['secrets'], 'control: a valid module scope runs on the worker');
    assert.deepStrictEqual(scoped.engineMeta.modulesRan, ['secrets']);
  });
});

describe('onModuleEnd', () => {
  it('fires once per module, in the parent, with the envelope the result carries', async () => {
    const seen = [];
    const res = await runFullEngineOffThread({ ...base(), onModuleEnd: (m) => { seen.push({ m, main: isMainThread }); } });
    assert.strictEqual(seen.length, res.modules.length, 'one call per module');
    assert.ok(seen.every((s) => s.main), 'called in the parent thread');
    assert.deepStrictEqual(seen.map((s) => s.m.name).sort(), res.modules.map((m) => m.name).sort());
    const byName = new Map(res.modules.map((m) => [m.name, m]));
    for (const { m } of seen) assert.deepStrictEqual(m, byName.get(m.name), 'the streamed envelope is the result envelope');
  });

  it('a throwing callback never stops the scan', async () => {
    let calls = 0;
    const res = await runFullEngineOffThread({ ...base(), onModuleEnd: () => { calls += 1; throw new Error('listener bug'); } });
    assert.ok(calls > 5 && calls === res.modules.length, 'it was called for every module');
    assert.ok(res.modules.length > 5 && res.totalIssues > 0, 'the scan finished and kept its findings');
  });
});

describe('failure is loud, never a silent pass', () => {
  it('a worker that cannot start runs in-process and says so', async () => {
    const real = fs.existsSync;
    const script = resolveEngineThreadScript();
    const errors = [];
    const originalError = console.error;
    fs.existsSync = (p) => (p === script ? false : real(p));
    console.error = (...args) => { errors.push(args.join(' ')); };
    let res;
    try {
      // The resolver probes each candidate with existsSync: hide the one script.
      res = await runFullEngineOffThread(base());
    } finally {
      fs.existsSync = real;
      console.error = originalError;
    }
    assert.strictEqual(res.engineMeta.thread, 'fallback-inline');
    assert.match(res.engineMeta.threadFallbackReason, /engine worker script not found/);
    assert.ok(errors.some((e) => /\[engine-thread\] cannot run the engine on a worker thread/.test(e)), 'the reason is logged');
    assert.ok(res.modules.length > 5 && res.totalIssues > 0, 'and the scan still ran, to completion');
    const ok = await runFullEngineOffThread(base());
    assert.strictEqual(ok.engineMeta.thread, 'worker', 'control: with the script present it runs on the worker');
  });

  it('a worker that dies after it started rejects instead of passing, and names why', async () => {
    await withFakeWorker("const { parentPort } = require('worker_threads'); parentPort.postMessage({ type: 'ready' }); process.exit(7);\n", async () => {
      const before = engineThreadCountsPerProcess().workerCrashed;
      await assert.rejects(runFullEngineOffThread(base()), (e) => {
        assert.match(e.message, /engine worker thread ended before finishing: exited with code 7/);
        assert.match(e.threadKilled, /exited with code 7/);
        return true;
      });
      assert.strictEqual(engineThreadCountsPerProcess().workerCrashed, before + 1, 'the per-process counter moved');
    });
  });
});

describe('a wedged worker is killed at deadline + grace', () => {
  const WEDGED = "const { parentPort } = require('worker_threads'); parentPort.postMessage({ type: 'ready' }); setInterval(() => {}, 1000);\n";

  it('rejects "not checked" once deadline + grace passes, and ends the thread', async () => {
    await withFakeWorker(WEDGED, async () => {
      const before = engineThreadCountsPerProcess().killedDeadline;
      const started = Date.now();
      await assert.rejects(
        runFullEngineOffThread({ ...base(), deadlineMs: Date.now() + 100, threadKillGraceMs: 300 }),
        (e) => /^engine worker exceeded its deadline: not checked/.test(e.message) && /deadline plus grace/.test(e.threadKilled),
      );
      assert.ok(Date.now() - started < 10000, 'answered at deadline + grace, not at some far ceiling');
      assert.strictEqual(engineThreadCountsPerProcess().killedDeadline, before + 1);
    });
  });

  it('control: a normal run with the same deadline-and-grace shape is not killed', async () => {
    const res = await runFullEngineOffThread({ ...base(), deadlineMs: Date.now() + 120000, threadKillGraceMs: 30000 });
    assert.strictEqual(res.engineMeta.thread, 'worker');
    assert.ok(res.modules.length > 5);
  });

  it('with no deadline the ceiling is the hosted scan budget plus grace (the one definition, imported)', () => {
    const { HOSTED_SCAN_BUDGET_MS } = require(lib('scan-queue-store.js'));
    assert.strictEqual(runner.engineWorkerKillAfterMs(undefined, 1000), HOSTED_SCAN_BUDGET_MS + 1000);
    const viaDeadline = runner.engineWorkerKillAfterMs(Date.now() + 5000, 1000);
    assert.ok(viaDeadline > 5500 && viaDeadline <= 6000, 'a deadline replaces the budget');
    assert.strictEqual(runner.engineWorkerKillAfterMs(Date.now() - 60000, 1000), 1000, 'a deadline already past leaves only the grace');
  });

  it('the grace sits inside the queue stuck threshold, so a killed scan is answered before its row is reclaimed', () => {
    const { HOSTED_SCAN_BUDGET_MS, STUCK_RUNNING_MINUTES } = require(lib('scan-queue-store.js'));
    assert.ok(HOSTED_SCAN_BUDGET_MS + runner.ENGINE_WORKER_KILL_GRACE_MS < STUCK_RUNNING_MINUTES * 60000);
    assert.ok(runner.ENGINE_WORKER_KILL_GRACE_MS >= 120000, 'longer than the per-module timeout, so a healthy late module is not killed');
  });
});

describe('a killed worker names the module that held it', () => {
  const STUCK = [
    "const { parentPort } = require('worker_threads');",
    "parentPort.postMessage({ type: 'ready' });",
    "parentPort.postMessage({ type: 'progress', name: 'fastMod' });",
    "parentPort.postMessage({ type: 'module', envelope: { name: 'fastMod', status: 'passed' } });",
    "parentPort.postMessage({ type: 'progress', name: 'slowMod' });",
    "setInterval(() => {}, 1000);",
    '',
  ].join('\n');

  it('the deadline kill carries the in-flight module, the finished count and the slowest, and logs one line', async () => {
    await withFakeWorker(STUCK, async () => {
      const warned = [];
      const realWarn = console.warn;
      console.warn = (...a) => { warned.push(a.join(' ')); };
      let caught;
      try {
        await runFullEngineOffThread({ ...base(), deadlineMs: Date.now() + 100, threadKillGraceMs: 400 }).catch((e) => { caught = e; });
      } finally {
        console.warn = realWarn;
      }
      assert.ok(caught, 'rejected');
      assert.strictEqual(caught.inFlightModule.name, 'slowMod');
      assert.strictEqual(typeof caught.inFlightModule.seconds, 'number');
      assert.strictEqual(caught.completedModules, 1);
      assert.strictEqual(caught.slowestModules[0].name, 'fastMod');
      assert.match(caught.threadKilled, /deadline plus grace\); in flight: slowMod for \d+ s; 1 modules finished; slowest: fastMod/);
      assert.ok(warned.some((l) => l.includes('in flight: slowMod')), 'one journal line names the module');
    });
  });

  it('a worker that dies mid-module says which one', async () => {
    const DIES = "const { parentPort } = require('worker_threads'); parentPort.postMessage({ type: 'ready' }); parentPort.postMessage({ type: 'progress', name: 'crashMod' }); setTimeout(() => process.exit(3), 50);\n";
    await withFakeWorker(DIES, async () => {
      await assert.rejects(runFullEngineOffThread(base()), (e) => e.inFlightModule && e.inFlightModule.name === 'crashMod' && /exited with code 3; in flight: crashMod/.test(e.threadKilled));
    });
  });

  it('control: a wedged worker that never reported a module keeps the plain message and no module fields set', async () => {
    const SILENT = "const { parentPort } = require('worker_threads'); parentPort.postMessage({ type: 'ready' }); setInterval(() => {}, 1000);\n";
    await withFakeWorker(SILENT, async () => {
      await assert.rejects(
        runFullEngineOffThread({ ...base(), deadlineMs: Date.now() + 100, threadKillGraceMs: 300 }),
        (e) => /\(deadline plus grace\)$/.test(e.threadKilled) && e.inFlightModule === null && e.completedModules === 0,
      );
    });
  });

  it('control: a normal run is unchanged and the result carries no progress fields', async () => {
    const res = await runFullEngineOffThread({ ...base(), deadlineMs: Date.now() + 120000, threadKillGraceMs: 30000 });
    assert.strictEqual(res.engineMeta.thread, 'worker');
    for (const k of ['inFlightModule', 'completedModules', 'slowestModules']) {
      assert.ok(!(k in res) && !(k in res.engineMeta), `${k} must not leak into a healthy result`);
    }
    const inline = await runFullEngine({ ...base(), onModuleStart: () => {} });
    assert.deepStrictEqual(shape(res), shape(inline));
  });
});

describe('the worker heap is limited', () => {
  const ALLOCATE = (mb) => `const { parentPort } = require('worker_threads');
parentPort.postMessage({ type: 'ready' });
const keep = [];
for (let i = 0; i < ${mb}; i += 1) keep.push(Buffer.alloc(0).toString() + 'x'.repeat(1024 * 1024).split('').join(''));
parentPort.postMessage({ type: 'done', result: { modules: [], totalIssues: 0, duration: 1, engine: 'cli', engineMeta: { held: keep.length } } });
`;

  it('a worker that allocates past the limit rejects with the out-of-memory reason', async () => {
    await withFakeWorker(ALLOCATE(2000), async () => {
      const before = engineThreadCountsPerProcess().killedOutOfMemory;
      await assert.rejects(runFullEngineOffThread({ ...base(), threadHeapMb: 48 }), (e) => /engine worker thread ended before finishing/.test(e.message) && /memory/i.test(e.threadKilled));
      assert.strictEqual(engineThreadCountsPerProcess().killedOutOfMemory, before + 1);
    });
  });

  it('control: a worker that allocates well under the same limit succeeds', async () => {
    await withFakeWorker(ALLOCATE(2), async () => {
      const res = await runFullEngineOffThread({ ...base(), threadHeapMb: 48 });
      assert.strictEqual(res.engineMeta.held, 2);
      assert.strictEqual(res.engineMeta.thread, 'worker');
    });
  });

  it('control: the real engine runs under a generous limit', async () => {
    const res = await runFullEngineOffThread({ ...base(), threadHeapMb: 512 });
    assert.strictEqual(res.engineMeta.thread, 'worker');
    assert.ok(res.modules.length > 5);
  });

  it('the limit is a positive integer, else the default', () => {
    const { engineWorkerHeapMb, ENGINE_WORKER_HEAP_MB_DEFAULT } = runner;
    assert.strictEqual(engineWorkerHeapMb(undefined), ENGINE_WORKER_HEAP_MB_DEFAULT);
    assert.strictEqual(engineWorkerHeapMb(256), 256);
    assert.strictEqual(engineWorkerHeapMb('256'), 256);
    for (const bad of [0, -5, 1.5, 'lots', '', '12MB', null, NaN]) {
      assert.strictEqual(engineWorkerHeapMb(bad), ENGINE_WORKER_HEAP_MB_DEFAULT, `${JSON.stringify(bad)} is not accepted`);
    }
  });
});

describe('what the dispatcher stores when the engine did not finish', () => {
  const live = require(lib('scan-memory-live.js'));
  // The plan must not depend on the machine the suite runs on (its cgroup, its RSS): fix it here.
  before(() => live.setPlanOverrideForTests(() => ({ childHeapMb: 512, concurrent: 2, webRssMb: 300, cgroupHighMb: 2560, cgroupMaxMb: 2816, plannedPeakMb: 0, slots: 2, holds: true, unitApplied: true })));
  after(() => live.setPlanOverrideForTests(null));
  const dispatch = loadTsTree('app/lib/scan-engine-dispatch.ts');
  const input = { tier: 'quick', owner: 'o', repo: 'r', files: SMALL.map((f) => f.path), fileContents: SMALL };

  /** The hosted engine is a child PROCESS (engine-child.js): swap its script for a stand-in found through the cwd. */
  async function withFakeChild(source, fn) {
    const dir = makeTempDir('gt-offthread-fakechild-');
    fs.mkdirSync(path.join(dir, 'app', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'app', 'lib', 'engine-child.js'), source);
    const real = fs.existsSync;
    const script = runner.resolveEngineChildScript();
    const cwd = process.cwd();
    fs.existsSync = (p) => (p === script ? false : real(p));
    process.chdir(dir);
    try { return await fn(); } finally { process.chdir(cwd); fs.existsSync = real; }
  }

  it('a child that dies is answered NOT CHECKED with its reason and the code, never the lighter engine on the web heap', async () => {
    await withFakeChild("require('fs').writeSync(3, JSON.stringify({ type: 'ready' }) + '\\n'); process.stdin.resume(); setTimeout(() => process.exit(9), 50);\n", async () => {
      const errors = [];
      const originalError = console.error;
      console.error = (...args) => { errors.push(args.join(' ')); };
      let res;
      try { res = await dispatch.runEngineForTier(input); } finally { console.error = originalError; }
      assert.strictEqual(res.engineUsed, 'cli');
      assert.strictEqual(res.engineMeta.thread, 'killed');
      assert.strictEqual(res.engineMeta.engineReason, 'engine:crashed');
      assert.strictEqual(res.engineMeta.gateStatus, 'NOT_CHECKED');
      assert.deepStrictEqual(res.modules, []);
      assert.match(res.engineMeta.threadKilled, /exited with code 9/);
      assert.ok(errors.some((e) => /CLI engine did not finish/.test(e)), 'and it is logged');
    });
  });

  it('control: a healthy run stores the child process, and no kill reason', async () => {
    const res = await dispatch.runEngineForTier(input);
    assert.strictEqual(res.engineUsed, 'cli');
    assert.strictEqual(res.engineMeta.thread, 'process');
    assert.strictEqual('threadKilled' in res.engineMeta, false);
  });

  it('a child that could not start is NOT CHECKED (retried by the queue), not run in the web process', async () => {
    const real = fs.existsSync;
    const script = runner.resolveEngineChildScript();
    fs.existsSync = (p) => (p === script ? false : real(p));
    const originalError = console.error;
    console.error = () => {};
    let res;
    try { res = await dispatch.runEngineForTier(input); } finally { fs.existsSync = real; console.error = originalError; }
    assert.strictEqual(res.engineUsed, 'cli');
    assert.strictEqual(res.engineMeta.engineReason, 'engine:could-not-start');
    assert.match(res.engineMeta.threadKilled, /engine child script not found/);
    assert.deepStrictEqual(res.modules, []);
  });
});

describe('the web process keeps its loop and its exit code', () => {
  it('process.exitCode is untouched by a run whose gate is BLOCKED', async () => {
    const before = process.exitCode;
    const res = await runFullEngineOffThread(base());
    assert.ok(res.totalIssues > 0);
    assert.strictEqual(process.exitCode, before);
  });

  it('leaves no workspace behind', async () => {
    const parent = makeTempDir('gt-offthread-clean-');
    await runFullEngineOffThread({ ...base(), workspaceParent: parent });
    assert.deepStrictEqual(fs.readdirSync(parent), []);
  });
});

describe('the kill line is built from the real runner callback shape', () => {
  const { TestResult } = require('../src/core/runner.js');

  it('names the in-flight module and real durations when fed the runner TestResult events', () => {
    const tracker = runner.makeProgressTracker();
    const names = [];
    const hook = runner.progressHook(
      (env) => tracker.end(env.name, env.duration),
      (name) => { names.push(name); tracker.start(name); },
    );
    const done = new TestResult('syntax');
    done.start();
    hook('module:start', done);
    done.endTime = done.startTime + 42;
    done.duration = 42;
    hook('module:end', done);
    const hung = new TestResult('hangingMod');
    hung.start();
    hook('module:start', hung);
    assert.deepStrictEqual(names, ['syntax', 'hangingMod']);
    const text = runner.progressSummary(tracker.snapshot());
    assert.match(text, /in flight: hangingMod for \d+ s/);
    assert.match(text, /slowest: syntax 42 ms/);
    assert.ok(tracker.snapshot().slowestModules[0].ms > 0);
  });

  it('control: a start event with no usable name prints unknown, never an empty string', () => {
    const tracker = runner.makeProgressTracker();
    runner.progressHook(() => {}, (n) => tracker.start(n))('module:start', {});
    assert.match(runner.progressSummary(tracker.snapshot()), /in flight: unknown for/);
  });
});
