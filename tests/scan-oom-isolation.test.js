'use strict';

/**
 * A scan-side failure never takes down, or runs inside, the web process (measured 2026-11-22: 61 aborts in 24 h, every
 * scan in flight lost each time). Pinned, each with its control:
 *   A. the engine runs in a child PROCESS (a thread limit cannot promise it). Every way the child can fail to answer is
 *      NOT CHECKED with its own reason and the engine is never invoked in this process. The queue retries only the
 *      transient reasons. Out of memory is called only on evidence (banner, the kernel's oom_kill counter, a heartbeat
 *      near the limit); an operator's kill -9 is `crashed`.
 *   B. nothing large travels a message channel: the files are written by the parent, the result is a capped file read
 *      hostile-proof (FIFO, link, token bomb), the child speaks a bounded line protocol on fd 3.
 *   C. the plan fits the real box: the limits are read from the process's OWN cgroup (fixture measured on the box), the
 *      plan is re-made at every scan start, one child at a time when the budget cannot be guaranteed.
 *   D. the child's environment and lifetime (SIGTERM ignored, exits when stdin closes, group killed, grandchild holding
 *      a pipe). E. the diff trace is bounded. F. the unit sync of the deploy.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const lib = (f) => path.resolve(__dirname, '..', 'website', 'app', 'lib', f);
const budget = require(lib('scan-memory-budget.js'));
const live = require(lib('scan-memory-live.js'));
const runner = require(lib('cli-engine-runner.js'));
const shutdown = require(lib('scan-shutdown.js'));
const { scanConcurrency, SCAN_CONCURRENCY_DEFAULT, isTerminalScanResult } = require(lib('scan-queue-store.js'));
const { changedLines, ALL, TRACE_MAX_BYTES } = require(lib('changed-lines.js'));
const { makeTempDir } = require('./helpers/tmp-dir');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { GateTest } = require('../src/index.js');

const SMALL = [{ path: 'package.json', content: '{"name":"x","version":"1.0.0"}\n' }, { path: 'index.js', content: 'module.exports = 1;\n' }];

/**
 * Stand-in engine children (the real one is website/app/lib/engine-child.js; same protocol: the job is one JSON line on
 * stdin, the child answers on fd 3, stdin closing ends it). They act by the job's `lane` (or the name of a `.lane` marker
 * file when the dispatcher built the job) and write a result file the way the real child does.
 */
const FAKE = `const fs = require('fs');
const cp = require('child_process');
const send = (m) => fs.writeSync(3, JSON.stringify(m) + '\\n');
const raw = (t) => fs.writeSync(3, t);
const goodResult = (job) => ({ modules: [{ name: 'm', status: 'passed', checks: 1, issues: 0, duration: 1 }], totalIssues: 0, duration: 1, engine: 'cli', engineMeta: { lane: job.lane, jobKeys: Object.keys(job).sort(), wsFiles: fs.readdirSync(job.preparedWorkspace.root).length } });
const done = (job, text) => { fs.writeFileSync(job.resultPath, text); send({ type: 'done', path: job.resultPath, bytes: Buffer.byteLength(text) }); process.exit(0); };
const hold = () => setInterval(() => {}, 1000);
const nearLimit = (job) => send({ type: 'mem', mem: { heapUsed: Math.floor(job.heapMb * 1048576 * 0.9), rss: 1 } });
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('end', () => process.exit(1));
process.stdin.on('close', () => process.exit(1));
process.stdin.on('data', (c) => {
  buf += c;
  const i = buf.indexOf('\\n');
  if (i < 0) return;
  const job = JSON.parse(buf.slice(0, i));
  buf = '';
  act(job);
});
function act(job) {
  const how = job.lane || (fs.readdirSync(job.preparedWorkspace.root).find((f) => f.endsWith('.lane')) || '').replace(/\\.lane$/, '');
  if (how === 'oom') { const a = 'y'.repeat(100e6).split(''); process.stdout.write(String(a.length)); }
  if (how === 'sigkill') process.kill(process.pid, 'SIGKILL');
  if (how === 'sigkill-mem') { nearLimit(job); process.kill(process.pid, 'SIGKILL'); }
  if (how === 'segv') process.kill(process.pid, 'SIGSEGV');
  if (how === 'abort134') process.exit(134);
  if (how === 'abort134-mem') { nearLimit(job); process.exit(134); }
  if (how === 'exit3') process.exit(3);
  if (how === 'hang') { hold(); return; }
  if (how === 'slow') { setTimeout(() => done(job, JSON.stringify(goodResult(job))), 400); return; }
  if (how === 'garbage-text') { raw('this is not json\\n'); hold(); return; }
  if (how === 'garbage-null') { raw('null\\n'); hold(); return; }
  if (how === 'garbage-number') { raw('42\\n'); hold(); return; }
  if (how === 'unknown-type') { send({ type: 'surprise' }); hold(); return; }
  if (how === 'done-null-result') { send({ type: 'done', result: null }); hold(); return; }
  if (how === 'done-no-path') { send({ type: 'done' }); hold(); return; }
  if (how === 'done-other-path') { send({ type: 'done', path: '/etc/hosts', bytes: 10 }); hold(); return; }
  if (how === 'done-lying-bytes') { send({ type: 'done', path: job.resultPath, bytes: job.resultMaxBytes + 1 }); hold(); return; }
  if (how === 'long-line') { try { raw('x'.repeat(3 * 1024 * 1024)); } catch { /* the parent closed the pipe */ } process.exit(0); }
  if (how === 'file-too-big') return done(job, JSON.stringify({ modules: [], totalIssues: 0, pad: 'x'.repeat(job.resultMaxBytes + 10) }));
  if (how === 'file-not-json') return done(job, '{not json');
  if (how === 'file-bad-shape') return done(job, JSON.stringify({ modules: null, totalIssues: 'many' }));
  if (how === 'file-missing') { send({ type: 'done', path: job.resultPath, bytes: 5 }); hold(); return; }
  if (how === 'file-fifo') { cp.execFileSync('mkfifo', [job.resultPath]); send({ type: 'done', path: job.resultPath, bytes: 5 }); hold(); return; }
  if (how === 'file-symlink') { fs.symlinkSync('/etc/hosts', job.resultPath); send({ type: 'done', path: job.resultPath, bytes: 5 }); hold(); return; }
  if (how === 'file-bomb-objects') { const t = '[' + '{},'.repeat(Math.floor(job.resultMaxBytes / 3) - 2) + '{}]'; fs.writeFileSync(job.resultPath, t); send({ type: 'done', path: job.resultPath, bytes: t.length }); hold(); return; }
  if (how === 'file-bomb-brackets') { const t = '['.repeat(job.resultMaxBytes - 10); fs.writeFileSync(job.resultPath, t); send({ type: 'done', path: job.resultPath, bytes: t.length }); hold(); return; }
  if (how === 'error-msg') { send({ type: 'error', name: 'Error', message: 'engine threw' }); process.exit(0); }
  if (how === 'too-large') { send({ type: 'result-too-large', bytes: 99 }); process.exit(0); }
  if (how === 'grandchild') {
    const g = cp.spawn('sleep', ['31.734'], { stdio: ['ignore', 'ignore', 2] });
        process.exit(7);
  }
  done(job, JSON.stringify(goodResult(job)));
}
send({ type: 'ready' });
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
  live.setPlanOverrideForTests(() => ({ childHeapMb: 64, concurrent: 2, webRssMb: 500, cgroupHighMb: 2560, cgroupMaxMb: 2816, plannedPeakMb: 0, slots: 2, holds: true, unitApplied: true }));
  try { return await fn(); } finally {
    live.setPlanOverrideForTests(null);
    process.chdir(cwd);
    fs.existsSync = real;
    if (savedHeap === undefined) delete process.env.GATETEST_ENGINE_WORKER_HEAP_MB; else process.env.GATETEST_ENGINE_WORKER_HEAP_MB = savedHeap;
  }
}

const quiet = async (fn) => {
  const e = console.error; const w = console.warn;
  console.error = () => {}; console.warn = () => {};
  try { return await fn(); } finally { console.error = e; console.warn = w; }
};

/** Run the child for `lane` (the stand-in keys on a `lane` option the runner passes through to the job). */
const runLane = (lane, extra = {}) => quiet(() => runner.runFullEngineInChild({ fileContents: SMALL, lane, threadHeapMb: 64, ...extra }));

/** Count engine runs in THIS process: any would mean the input ran on the web heap. */
function spyEngineInProcess() {
  const orig = [GateTest.prototype.runSuite, GateTest.prototype.runModules];
  const calls = { n: 0 };
  GateTest.prototype.runSuite = function spied(...a) { calls.n += 1; return orig[0].apply(this, a); };
  GateTest.prototype.runModules = function spied(...a) { calls.n += 1; return orig[1].apply(this, a); };
  return { calls, restore() { [GateTest.prototype.runSuite, GateTest.prototype.runModules] = orig; } };
}

const dispatch = loadTsTree('app/lib/scan-engine-dispatch.ts');
// The dispatcher cannot pass a `lane`; the stand-in reads it from the name of a marker file instead.
const job = (lane) => ({ tier: 'quick', owner: 'o', repo: 'r', files: [`${lane}.lane`, 'package.json'], fileContents: [{ path: `${lane}.lane`, content: 'x\n' }, SMALL[0]] });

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

describe('A: the engine runs in a child process and never in the web process', () => {
  it('why a thread limit is not enough: a large allocation aborts the PARENT of a limited worker thread', () => {
    const r = workerThreadShape('split');
    assert.ok(r.status === 134 || r.signal === 'SIGABRT', `the whole process aborted (status ${r.status}, signal ${r.signal})`);
    assert.match(r.err, /heap out of memory|Reached heap limit/);
    const control = workerThreadShape('objects');
    assert.strictEqual(control.status, 0, 'control: a plain allocation loop ends only the worker');
    assert.match(control.out, /ERR_WORKER_OUT_OF_MEMORY/);
    assert.match(control.out, /PARENT-ALIVE/);
  });

  it('the same shape in a child: the parent survives; NOT CHECKED with the authored reason; the other lane completes', async () => {
    const spy = spyEngineInProcess();
    try {
      await withFakeChild(FAKE, async () => {
        const [oom, fine] = await quiet(() => Promise.all([dispatch.runEngineForTier({ ...job('oom') }), dispatch.runEngineForTier({ ...job('fine') })]));
        assert.strictEqual(oom.engineUsed, 'cli', 'not the in-memory runTier on the web heap');
        assert.deepStrictEqual(oom.modules, []);
        assert.strictEqual(oom.engineMeta.outOfMemory, true);
        assert.strictEqual(oom.engineMeta.engineReason, 'engine:out-of-memory');
        assert.strictEqual(oom.engineMeta.gateStatus, 'NOT_CHECKED');
        assert.strictEqual(oom.engineMeta.error, budget.OUT_OF_MEMORY_REASON);
        assert.match(budget.OUT_OF_MEMORY_REASON, /not a finding in your code/);
        assert.strictEqual(fine.engineUsed, 'cli', 'control: the other lane ran in its own child');
        assert.strictEqual(fine.engineMeta.thread, 'process');
        assert.strictEqual(runner.engineChildCount(), 0, 'no child outlives its scan');
      });
    } finally { spy.restore(); }
    assert.strictEqual(spy.calls.n, 0, 'the engine was never invoked in this process');
  });

  // name, lane, extra options, reason, terminal. Every row: engine NOT invoked here, the reason, the queue's decision.
  const REASONS = [
    ['SIGKILL nobody here sent and no memory evidence (an operator kill -9)', 'sigkill', {}, 'engine:crashed', false],
    ['SIGKILL after a heartbeat at 90% of the child heap limit', 'sigkill-mem', {}, 'engine:out-of-memory', true],
    ['SIGKILL while the cgroup oom_kill counter rose (the kernel killer)', 'sigkill', { oomKillReader: (() => { let n = 0; return () => { n += 1; return n === 1 ? 4 : 5; }; })() }, 'engine:out-of-memory', true],
    ['exit 134 without the banner and no memory figure', 'abort134', {}, 'engine:crashed', false],
    ['exit 134 without the banner after a near-limit heartbeat', 'abort134-mem', {}, 'engine:out-of-memory', true],
    ['SIGSEGV', 'segv', {}, 'engine:crashed', false],
    ['any other exit code', 'exit3', {}, 'engine:crashed', false],
    ['the engine threw in the child', 'error-msg', {}, 'engine:crashed', false],
    ['the deadline passed (a hung child is killed here)', 'hang', () => ({ deadlineMs: Date.now() + 300, threadKillGraceMs: 100 }), 'engine:timeout', true],
    ['a node binary that will not start', 'fine', { threadExecPath: '/nonexistent/node-binary' }, 'engine:could-not-start', false],
    ['the child says its result is too large even trimmed', 'too-large', {}, 'engine:result-too-large', true],
    ['the child announces a result over the cap', 'done-lying-bytes', {}, 'engine:result-too-large', true],
    ['the result file is over the cap (never parsed)', 'file-too-big', { resultMaxBytes: 4096 }, 'engine:result-too-large', true],
    ['a line over the bound on the child pipe', 'long-line', {}, 'engine:crashed', false],
    ['the plan has no room for a child right now', 'fine', { threadHeapMb: undefined, threadPlan: () => ({ childHeapMb: 0, concurrent: 1, webRssMb: 1210, cgroupHighMb: 1536, cgroupMaxMb: 2048 }) }, 'engine:memory-budget', false],
  ];
  for (const [name, lane, extraDef, reason, terminal] of REASONS) {
    it(`${name}: ${reason}, engine not run in the web process, ${terminal ? 'terminal' : 'retried by the queue'}`, async () => {
      // The deadline is read when the test RUNS: one computed at module load is already spent by then (and a spent budget never starts a child).
      const extra = typeof extraDef === 'function' ? extraDef() : extraDef;
      const spy = spyEngineInProcess();
      try {
        await withFakeChild(FAKE, async () => {
          await assert.rejects(runLane(lane, extra), (e) => e.engineReason === reason);
          if (Object.keys(extra).length === 0) {
            const res = await quiet(() => dispatch.runEngineForTier({ ...job(lane) }));
            assert.strictEqual(res.engineUsed, 'cli', 'never the in-memory runTier');
            assert.strictEqual(res.engineMeta.engineReason, reason);
            assert.strictEqual(res.engineMeta.gateStatus, 'NOT_CHECKED');
            assert.strictEqual(res.engineMeta.error, budget.ENGINE_REASONS[reason].text);
          }
        });
      } finally { spy.restore(); }
      assert.strictEqual(spy.calls.n, 0, 'the engine was never invoked in this process');
      assert.strictEqual(budget.ENGINE_REASONS[reason].terminal, terminal);
      assert.strictEqual(isTerminalScanResult({ notCheckedReason: reason }, 'x'), terminal, 'the queue decision');
      assert.strictEqual(runner.engineChildCount(), 0);
    });
  }

  it('malformed answers are a crashed child, once, and never an exception in the parent', async () => {
    await withFakeChild(FAKE, async () => {
      for (const lane of ['garbage-text', 'garbage-null', 'garbage-number', 'unknown-type', 'done-null-result', 'done-no-path', 'done-other-path', 'file-not-json', 'file-bad-shape', 'file-missing']) {
        await assert.rejects(runLane(lane), (e) => e.engineReason === 'engine:crashed', lane);
      }
    });
  });

  it('control: a well-formed answer is the result, from a file, and the job carried no file text', async () => {
    await withFakeChild(FAKE, async () => {
      const res = await runLane('fine');
      assert.strictEqual(res.engineMeta.thread, 'process');
      assert.strictEqual(res.engineMeta.wsFiles, 2, 'the parent wrote both files to the workspace');
      assert.ok(!res.engineMeta.jobKeys.includes('fileContents'), `the job carried no file text: ${res.engineMeta.jobKeys}`);
      assert.deepStrictEqual(res.engineMeta.jobKeys.filter((k) => ['preparedWorkspace', 'resultPath', 'resultMaxBytes'].includes(k)).sort(), ['preparedWorkspace', 'resultMaxBytes', 'resultPath']);
    });
  });

  it('while the process is shutting down an abnormal child end does not settle: the shutdown gives the attempt back', async () => {
    shutdown.resetForTests();
    const KEY = Symbol.for('gatetest.scan-shutdown.state');
    globalThis[KEY] = { inFlight: new Map(), stopping: true, installed: false };
    try {
      await withFakeChild(FAKE, async () => {
        let settled = false;
        const p = quiet(() => runner.runFullEngineInChild({ fileContents: SMALL, lane: 'segv', threadHeapMb: 64 })).then(() => { settled = true; }, () => { settled = true; });
        await new Promise((r) => setTimeout(r, 1200));
        assert.strictEqual(settled, false, 'neither resolved nor rejected: no consumed attempt');
        assert.strictEqual(runner.engineChildCount(), 0, 'but the child is cleaned up');
        void p;
      });
    } finally { shutdown.resetForTests(); }
    // CONTROL: the same crash when not shutting down rejects.
    await withFakeChild(FAKE, async () => {
      await assert.rejects(runLane('segv'), (e) => e.engineReason === 'engine:crashed');
    });
  });

  it('the real engine through the child gives the same answer as in-process, and one over the cap is refused', async () => {
    const files = [...SMALL, { path: '.env', content: 'API_KEY=sk_live_abcdefghijklmnopqrstuvwx\n' }, { path: 'a.js', content: 'const k = "AKIAIOSFODNN7EXAMPLE";\nmodule.exports = k;\n' }];
    const inProc = await runner.runFullEngine({ fileContents: files, suite: 'quick', workspaceParent: makeTempDir('gt-oom-ws-') });
    const viaChild = await runner.runFullEngineInChild({ fileContents: files, suite: 'quick' });
    const names = (r) => r.modules.map((m) => `${m.name}:${m.status}:${m.issues}`);
    assert.deepStrictEqual(names(viaChild), names(inProc));
    assert.strictEqual(viaChild.totalIssues, inProc.totalIssues);
    assert.ok(inProc.totalIssues > 0, 'control: the fixture raises findings');
    const size = Buffer.byteLength(JSON.stringify(viaChild));
    assert.ok(size > 1000, 'control: the real result is bigger than the cap used next');
    await assert.rejects(runner.runFullEngineInChild({ fileContents: files, suite: 'quick', resultMaxBytes: 300 }), (e) => e.engineReason === 'engine:result-too-large');
  });

  it('the executor maps every engine reason, terminal ones to notChecked and transient ones to a failed result', () => {
    const src = fs.readFileSync(lib('scan-executor.ts'), 'utf8');
    assert.match(src, /engineMeta\.engineReason !== "string"/);
    assert.match(src, /ENGINE_REASONS\[reason\]\?\.terminal/);
    assert.strictEqual((src.match(/engineNotCheckedResult\(startTime/g) || []).length, 4, 'defined once, used at the direct, gitlab and hosted paths');
  });

  it('there is no in-process fallback on the hosted path (pinned: no runTier after a child failure, no inline run)', () => {
    const d = fs.readFileSync(lib('scan-engine-dispatch.ts'), 'utf8');
    const cliBlock = d.slice(d.indexOf('if (cliEnabled) {'), d.indexOf('const fallback = await runTier'));
    assert.doesNotMatch(cliBlock, /runTier\(/);
    assert.doesNotMatch(d, /falls back to runTier|also falls back to runTier/, 'no stale comment promising a fallback');
    const src = fs.readFileSync(lib('cli-engine-runner.js'), 'utf8');
    assert.doesNotMatch(src.slice(src.indexOf('async function runFullEngineInChild')), /runFullEngine\(\{/);
  });

  it('the exit classifier: banner, the kernel counter and a near-limit heartbeat are memory; an operator kill and the rest crashed', () => {
    const heapMb = 100;
    const near = { heapUsed: 70 * 1048576, rss: 200 * 1048576 };
    const far = { heapUsed: 10 * 1048576, rss: 20 * 1048576 };
    assert.strictEqual(runner.classifyChildEnd({ code: 134, stderrTail: 'FATAL ERROR: Reached heap limit Allocation failed' }), 'engine:out-of-memory');
    assert.strictEqual(runner.classifyChildEnd({ signal: 'SIGABRT', stderrTail: 'Ineffective mark-compacts near heap limit' }), 'engine:out-of-memory');
    assert.strictEqual(runner.classifyChildEnd({ signal: 'SIGKILL', ours: false, oomKillsRose: true }), 'engine:out-of-memory');
    assert.strictEqual(runner.classifyChildEnd({ signal: 'SIGKILL', mem: near, heapMb }), 'engine:out-of-memory');
    assert.strictEqual(runner.classifyChildEnd({ code: 134, stderrTail: '', mem: near, heapMb }), 'engine:out-of-memory');
    assert.strictEqual(runner.classifyChildEnd({ signal: 'SIGKILL', mem: far, heapMb }), 'engine:crashed', 'an operator kill -9 is not memory');
    assert.strictEqual(runner.classifyChildEnd({ signal: 'SIGKILL' }), 'engine:crashed');
    assert.strictEqual(runner.classifyChildEnd({ code: 134, stderrTail: '', mem: far, heapMb }), 'engine:crashed');
    assert.strictEqual(runner.classifyChildEnd({ signal: 'SIGKILL', ours: true, oomKillsRose: true }), 'engine:crashed');
    assert.strictEqual(runner.classifyChildEnd({ signal: 'SIGSEGV', mem: near, heapMb }), 'engine:crashed');
    assert.strictEqual(runner.classifyChildEnd({ code: 1, stderrTail: 'Reached heap limit' }), 'engine:crashed');
  });

  it('the queue: out of memory, too large and time are terminal; memory-budget, could-not-start and crashed retry; others unchanged', () => {
    for (const r of ['engine:out-of-memory', 'engine:result-too-large', 'engine:timeout']) assert.strictEqual(isTerminalScanResult({ notCheckedReason: r }, 'm'), true, r);
    for (const r of ['engine:memory-budget', 'engine:could-not-start', 'engine:crashed']) assert.strictEqual(isTerminalScanResult({ notCheckedReason: r }, 'm'), false, r);
    assert.strictEqual(isTerminalScanResult({ notCheckedReason: 'git-host:server_error' }, 'worker lost'), false, 'control: a transient git-host reason still retries');
  });
});

describe('B: a hostile or broken child cannot hurt the parent through its result or its pipe', () => {
  const heapGrowthMb = async (fn) => {
    if (global.gc) global.gc();
    const before = process.memoryUsage().heapUsed;
    let peak = before;
    const t = setInterval(() => { peak = Math.max(peak, process.memoryUsage().heapUsed); }, 5);
    try { await fn(); } finally { clearInterval(t); }
    return (peak - before) / 1048576;
  };

  it('a FIFO or a link as the result ends crashed at once instead of hanging the parent', async () => {
    await withFakeChild(FAKE, async () => {
      const t0 = Date.now();
      await assert.rejects(runLane('file-fifo'), (e) => e.engineReason === 'engine:crashed' && /not a regular file/.test(e.threadKilled));
      await assert.rejects(runLane('file-symlink'), (e) => e.engineReason === 'engine:crashed' && /not a regular file/.test(e.threadKilled));
      assert.ok(Date.now() - t0 < 20000, 'neither read blocked');
    });
  });

  it('a 4 MB result of `[{},{},...]` or of `[` is refused before it is parsed, and the parent heap does not follow it', async () => {
    await withFakeChild(FAKE, async () => {
      for (const lane of ['file-bomb-objects', 'file-bomb-brackets']) {
        const growth = await heapGrowthMb(() => assert.rejects(runLane(lane, { resultMaxBytes: 4 * 1024 * 1024 }), (e) => e.engineReason === 'engine:crashed' && /structural tokens/.test(e.threadKilled)));
        assert.ok(growth < 40, `${lane}: parent heap grew ${growth.toFixed(1)} MB`);
      }
    });
  });

  it('a real result is far under the token bound; the bound is 4x the measured density', () => {
    // MEASURED 2026-11-23: a real full-suite result has 27,403 structural tokens in 1,022,178 bytes = 0.0268 per byte.
    assert.ok(budget.RESULT_MAX_TOKENS_PER_BYTE >= 4 * 0.0268 - 0.001 && budget.RESULT_MAX_TOKENS_PER_BYTE <= 0.12);
    const text = Buffer.from(JSON.stringify({ modules: [{ name: 'a', details: ['x', 'y'] }], totalIssues: 1 }));
    assert.strictEqual(runner.countStructuralTokens(text), 7);
    const file = path.join(makeTempDir('gt-oom-read-'), 'result.json');
    fs.writeFileSync(file, text);
    assert.strictEqual(runner.readBoundedResult(file, 1 << 20).ok, true, 'control: a real-shaped result is read');
  });

  it('a line over the bound is a crashed child; the line reader bounds a line before it is parsed', () => {
    const lines = []; let overflowed = 0;
    const feed = runner.makeLineReader(10, (l) => lines.push(l), () => { overflowed += 1; });
    feed('abc\nde'); feed('f\n');
    assert.deepStrictEqual(lines, ['abc', 'def']);
    feed('x'.repeat(11));
    assert.strictEqual(overflowed, 1);
    feed('more\n');
    assert.deepStrictEqual(lines, ['abc', 'def'], 'after an overflow nothing more is read');
  });

  it('a child that spawns a grandchild holding the pipe and exits is judged at its exit, and the grandchild dies with the scan', async () => {
    await withFakeChild(FAKE, async () => {
      const t0 = Date.now();
      await assert.rejects(runLane('grandchild'), (e) => e.engineReason === 'engine:crashed' && /code 7/.test(e.threadKilled));
      assert.ok(Date.now() - t0 < 5000, `judged at exit, not after the deadline (${Date.now() - t0} ms)`);
      let alive = true;
      for (let i = 0; i < 20 && alive; i += 1) {
        alive = spawnSync('pgrep', ['-f', 'sleep 31.734']).status === 0;
        if (alive) await new Promise((r) => setTimeout(r, 100));
      }
      assert.strictEqual(alive, false, 'the grandchild was killed with the child\'s process group');
    });
  });

  it('the real child ignores SIGTERM (the parent decides what a running scan becomes) and ends when its stdin closes', async () => {
    const c = spawn(process.execPath, [runner.resolveEngineChildScript(), '--engine-child'], { stdio: ['pipe', 'ignore', 'pipe', 'pipe'], env: runner.engineChildEnv(process.env) });
    const exited = new Promise((r) => c.once('exit', (code, signal) => r({ code, signal })));
    await new Promise((resolve, reject) => { const t = setTimeout(() => reject(new Error('child never said ready')), 20000); c.stdio[3].once('data', () => { clearTimeout(t); resolve(); }); });
    c.kill('SIGTERM');
    const early = await Promise.race([exited, new Promise((r) => setTimeout(() => r('still-alive'), 800))]);
    assert.strictEqual(early, 'still-alive', 'SIGTERM did not end it');
    c.stdin.end();
    const end = await Promise.race([exited, new Promise((r) => setTimeout(() => r('hung'), 8000))]);
    assert.notStrictEqual(end, 'hung', 'closing stdin ended it');
    assert.strictEqual(end.code, 1);
  });

  it('a plan with one child at a time holds a second scan back instead of starting it', async () => {
    await withFakeChild(FAKE, async () => {
      const plan = () => ({ childHeapMb: 64, concurrent: 1, webRssMb: 500, cgroupHighMb: 1536, cgroupMaxMb: 2048 });
      let peak = 0;
      const t = setInterval(() => { peak = Math.max(peak, runner.engineChildCount()); }, 20);
      try {
        const [a, b] = await quiet(() => Promise.all([
          runner.runFullEngineInChild({ fileContents: SMALL, lane: 'slow', threadPlan: plan }),
          runner.runFullEngineInChild({ fileContents: SMALL, lane: 'slow', threadPlan: plan }),
        ]));
        assert.strictEqual(a.engineMeta.thread, 'process');
        assert.strictEqual(b.engineMeta.thread, 'process');
      } finally { clearInterval(t); }
      assert.strictEqual(peak, 1, 'never two children at once');
      const two = () => ({ childHeapMb: 64, concurrent: 2, webRssMb: 500, cgroupHighMb: 2560, cgroupMaxMb: 2816 });
      peak = 0;
      const t2 = setInterval(() => { peak = Math.max(peak, runner.engineChildCount()); }, 20);
      try {
        await quiet(() => Promise.all([
          runner.runFullEngineInChild({ fileContents: SMALL, lane: 'slow', threadPlan: two, interactive: true }),
          runner.runFullEngineInChild({ fileContents: SMALL, lane: 'slow', threadPlan: two, interactive: true }),
        ]));
      } finally { clearInterval(t2); }
      assert.strictEqual(peak, 2, 'control: a plan for two runs two interactive scans');
      peak = 0;
      const t3 = setInterval(() => { peak = Math.max(peak, runner.engineChildCount()); }, 20);
      try {
        await quiet(() => Promise.all([
          runner.runFullEngineInChild({ fileContents: SMALL, lane: 'slow', threadPlan: two }),
          runner.runFullEngineInChild({ fileContents: SMALL, lane: 'slow', threadPlan: two }),
        ]));
      } finally { clearInterval(t3); }
      assert.strictEqual(peak, 1, 'queue scans stop one slot short of the plan, so a visitor always has a slot');
    });
  });
});

describe('B2: the result is a bounded file, validated before it is believed', () => {
  const base = () => ({ modules: [{ name: 'a', status: 'failed', checks: 1, issues: 300, duration: 1, details: Array.from({ length: 300 }, (_, i) => `finding ${i} `.padEnd(400, 'x')) }], totalIssues: 300, engine: 'cli', findings: Array.from({ length: 400 }, (_, i) => ({ id: i, text: 'y'.repeat(300) })), engineMeta: { ignoreWarnings: ['w'.repeat(5000)], coverage: { treePaths: 'p'.repeat(5000) }, deferred: Array.from({ length: 80 }, (_, i) => `m${i}`) } });

  it('under the cap nothing is cut; over it the cuts are made in the stated order and recorded', () => {
    const size = (r) => Buffer.byteLength(JSON.stringify(r));
    const whole = size(base());
    assert.strictEqual(runner.boundEngineResult(base(), whole + 1).truncated, null);
    const r1 = base(); r1.modules[0].details = r1.modules[0].details.slice(0, 50); const s1 = size(r1);
    const r2 = JSON.parse(JSON.stringify(r1)); r2.findings = r2.findings.slice(0, 200); const s2 = size(r2);
    const r3 = JSON.parse(JSON.stringify(r2)); delete r3.engineMeta.ignoreWarnings; delete r3.engineMeta.coverage; r3.engineMeta.deferred = r3.engineMeta.deferred.slice(0, 50); const s3 = size(r3);
    assert.ok(whole > s1 && s1 > s2 && s2 > s3, `stages shrink: ${whole} ${s1} ${s2} ${s3}`);
    const one = runner.boundEngineResult(base(), s1 + 1000);
    assert.ok(one.truncated.detailsCut > 0 && one.truncated.findingsCut === 0 && one.truncated.metaDropped.length === 0, 'only the details were cut');
    const two = runner.boundEngineResult(base(), s2 + 1000);
    assert.ok(two.truncated.findingsCut > 0 && two.truncated.metaDropped.length === 0, 'then findings');
    const three = runner.boundEngineResult(base(), s3 + 1000);
    assert.ok(three.truncated.metaDropped.includes('ignoreWarnings'), 'then the engineMeta extras');
    assert.strictEqual(JSON.parse(three.text).engineMeta.resultTruncated.detailsCut, three.truncated.detailsCut, 'the cut is in the result itself');
    assert.strictEqual(runner.boundEngineResult(base(), 100).tooLarge, true, 'still over after every step: too large');
  });

  it('the shape check accepts a real result and refuses garbage', () => {
    assert.strictEqual(runner.validateEngineResult(base()).ok, true);
    for (const bad of [null, 5, [], {}, { modules: null, totalIssues: 1 }, { modules: [{}], totalIssues: 1 }, { modules: [], totalIssues: 'x' }, { modules: [], totalIssues: 1, findings: {} }, { modules: [], totalIssues: 1, engineMeta: [] }]) {
      assert.strictEqual(runner.validateEngineResult(bad).ok, false, JSON.stringify(bad));
    }
  });

  it('the cap is sized from measurement, and the parse cost of it fits inside the web heap with the slots', () => {
    // MEASURED 2026-11-23, this repository, full suite through the child: 4,923 files / 44 MB of text, 85 modules, 1,550
    // issues, 500 findings (the engine's own cap), at most 201 details per module: a 1.34 MB result file. The engine caps
    // findings at 500 and details at about 200 per module, so a 6,000-file run is bounded near 100 modules x 200 details x
    // 300 bytes + 500 findings x 1 KB = about 7 MB; the cap is more than twice that.
    const measuredRepoBytes = 1343171;
    assert.ok(budget.RESULT_MAX_BYTES >= 10 * measuredRepoBytes);
    const parseMb = (SCAN_CONCURRENCY_DEFAULT * budget.RESULT_MAX_BYTES * budget.RESULT_PARSE_FACTOR) / (1024 * 1024);
    assert.ok(parseMb <= budget.WEB_HEAP_MB * 0.25, `${parseMb} MB of parsed results must fit a quarter of the web heap`);
  });
});

/** The fixture measured on the box 2026-11-23 (read-only, by the lead): the service sees the ROOT cgroup mount. */
const BOX_FILES = (maxBytes, highBytes) => ({
  '/proc/self/cgroup': '0::/system.slice/gatetest-web.service\n',
  '/sys/fs/cgroup/system.slice/gatetest-web.service/memory.max': `${maxBytes}\n`,
  '/sys/fs/cgroup/system.slice/gatetest-web.service/memory.high': `${highBytes}\n`,
  '/sys/fs/cgroup/system.slice/gatetest-web.service/memory.events': 'low 0\nhigh 18577\nmax 0\noom 0\noom_kill 0\n',
});
const fakeFs = (map) => (p) => { if (p in map) return map[p]; throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' }); };
const MB = 1048576;

describe('C: the plan fits the real box, from the process\'s own cgroup, re-made at every scan start', () => {
  const unit = fs.readFileSync(path.resolve(__dirname, '..', 'infra', 'systemd', 'gatetest-web.service'), 'utf8');
  const mb = (v) => (/G$/.test(v) ? parseInt(v, 10) * 1024 : parseInt(v, 10));

  it('reads the limit from /proc/self/cgroup (the fixture: /sys/fs/cgroup/memory.max does not exist)', () => {
    const cg = live.readOwnCgroup({ platform: 'linux', readFile: fakeFs(BOX_FILES(2147483648, 1610612736)) });
    assert.deepStrictEqual([cg.maxMb, cg.highMb, cg.source, cg.path], [2048, 1536, 'cgroup-v2', '/system.slice/gatetest-web.service']);
    assert.strictEqual(live.readOomKills({ platform: 'linux', readFile: fakeFs(BOX_FILES(2147483648, 1610612736)) }), 0);
    // CONTROL: the previous reader looked at the root file only and saw nothing on this box.
    assert.strictEqual(budget.planCapMb({ highMb: null, maxMb: null }), null);
  });

  it('a nested path takes the smallest limit of the path and its parents; "max" and missing files are no limit', () => {
    const files = {
      '/proc/self/cgroup': '0::/a.slice/b.slice/c.service\n',
      '/sys/fs/cgroup/a.slice/b.slice/c.service/memory.max': '2147483648',
      '/sys/fs/cgroup/a.slice/b.slice/memory.max': '1073741824',
      '/sys/fs/cgroup/a.slice/memory.max': 'max',
      '/sys/fs/cgroup/a.slice/b.slice/c.service/memory.high': 'max',
    };
    const cg = live.readOwnCgroup({ platform: 'linux', readFile: fakeFs(files) });
    assert.deepStrictEqual([cg.maxMb, cg.highMb], [1024, null]);
    const none = live.readOwnCgroup({ platform: 'linux', readFile: fakeFs({ '/proc/self/cgroup': '0::/x.service\n', '/sys/fs/cgroup/x.service/memory.max': 'max' }) });
    assert.deepStrictEqual([none.maxMb, none.highMb, none.source], [null, null, 'cgroup-v2:unlimited-or-unreadable']);
    const missing = live.readOwnCgroup({ platform: 'linux', readFile: fakeFs({}) });
    assert.strictEqual(missing.maxMb, null);
    assert.strictEqual(missing.source, 'unreadable');
  });

  it('v1 memory controller, the root fallback, and not Linux', () => {
    const v1 = live.readOwnCgroup({ platform: 'linux', readFile: fakeFs({ '/proc/self/cgroup': '12:cpu:/x\n4:memory:/docker/abc\n', '/sys/fs/cgroup/memory/docker/abc/memory.limit_in_bytes': '3221225472', '/sys/fs/cgroup/memory/docker/memory.limit_in_bytes': '9223372036854771712' }) });
    assert.deepStrictEqual([v1.maxMb, v1.source], [3072, 'cgroup-v1']);
    const root = live.readOwnCgroup({ platform: 'linux', readFile: fakeFs({ '/proc/self/cgroup': '0::/\n', '/sys/fs/cgroup/memory.max': '2147483648' }) });
    assert.strictEqual(root.maxMb, 2048);
    assert.strictEqual(live.readOwnCgroup({ platform: 'darwin', readFile: fakeFs({}) }).source, 'not-linux');
  });

  const plan = (maxBytes, highBytes, rssMb, extra = {}) => live.liveMemoryBudget({ platform: 'linux', readFile: fakeFs(BOX_FILES(maxBytes, highBytes)), rssBytes: rssMb * MB, heapLimitBytes: 2003 * MB, slots: 2, env: {}, log: () => {}, ...extra });

  it('OLD unit on the box (max 2,048 MB, high 1,536 MB, web RSS 1,210 MB): no child fits, scans are deferred; not applied', () => {
    const p = plan(2147483648, 1610612736, 1210);
    assert.deepStrictEqual([p.childHeapMb, p.holds, p.unitApplied, p.cgroupMaxMb, p.cgroupHighMb], [0, false, false, 2048, 1536]);
    assert.ok(p.plannedPeakMb <= Math.floor(1536 * budget.MARGIN_RATIO), 'what is planned stays under the throttle point');
  });

  it('NEW unit (max 2,816, high 2,560, web RSS 704): two children of 512 MB, planned peak 2,240, applied', () => {
    const p = plan(2816 * MB, 2560 * MB, 704);
    assert.deepStrictEqual([p.childHeapMb, p.concurrent, p.plannedPeakMb, p.holds, p.unitApplied], [512, 2, 2240, true, true]);
    assert.ok(p.plannedPeakMb <= 2560 * budget.MARGIN_RATIO && p.plannedPeakMb <= 2816 * budget.MARGIN_RATIO);
  });

  it('a web process that has grown shrinks the child heap, then to one child, then defers (re-made at each scan start)', () => {
    const at = (rss) => plan(2816 * MB, 2560 * MB, rss);
    const small = at(704); const grown = at(1000); const bigger = at(1500); const huge = at(2300);
    assert.deepStrictEqual([small.childHeapMb, small.concurrent], [512, 2]);
    assert.ok(grown.childHeapMb < 512 && grown.childHeapMb >= budget.MIN_CHILD_HEAP_MB && grown.concurrent === 2 && grown.holds === false, `${JSON.stringify(grown)}`);
    assert.strictEqual(bigger.concurrent, 1, 'two no longer fit: one child at a time');
    assert.ok(bigger.childHeapMb >= budget.MIN_CHILD_HEAP_MB);
    assert.strictEqual(huge.childHeapMb, 0, 'no room at all: defer');
    for (const p of [small, grown, bigger]) assert.ok(p.plannedPeakMb <= Math.floor(2560 * budget.MARGIN_RATIO), `peak ${p.plannedPeakMb} within the throttle point`);
  });

  it('an unreadable limit cannot be guaranteed: ONE child at a time, said as not_checked', () => {
    const p = live.liveMemoryBudget({ platform: 'linux', readFile: fakeFs({}), rssBytes: 700 * MB, heapLimitBytes: 700 * MB, slots: 2, env: {}, log: () => {} });
    assert.deepStrictEqual([p.holds, p.concurrent, p.unitApplied], ['not_checked', 1, 'not_checked']);
    assert.ok(p.childHeapMb >= budget.MIN_CHILD_HEAP_MB);
    assert.strictEqual(live.liveMemoryBudget({ platform: 'darwin', rssBytes: 700 * MB, heapLimitBytes: MB, slots: 2, env: {}, log: () => {} }).holds, 'not_checked');
  });

  it('a smaller override is honoured; one that does not fit is clamped', () => {
    assert.strictEqual(plan(2816 * MB, 2560 * MB, 704, { env: { GATETEST_ENGINE_WORKER_HEAP_MB: '300' } }).childHeapMb, 300);
    assert.strictEqual(plan(2816 * MB, 2560 * MB, 704, { env: { GATETEST_ENGINE_WORKER_HEAP_MB: '9000' } }).childHeapMb, 569);
  });

  it('the budget table for both units, asserted from the constants and the fixture numbers', () => {
    const { oldUnit, newUnit } = budget.BUDGET_TABLE;
    assert.deepStrictEqual([oldUnit.highMb, oldUnit.maxMb, oldUnit.webRssMb, oldUnit.childHeapMb, oldUnit.plannedPeakMb, oldUnit.capMb, oldUnit.hostLeftMb], [1536, 2048, 1210, 0, 1338, 1413, 1862]);
    assert.deepStrictEqual([newUnit.highMb, newUnit.maxMb, newUnit.childHeapMb, newUnit.concurrent, newUnit.plannedPeakMb, newUnit.capMb, newUnit.hostLeftMb], [2560, 2816, 512, 2, 2240, 2355, 1094]);
    assert.ok(newUnit.plannedPeakMb <= newUnit.capMb && newUnit.capMb <= Math.floor(newUnit.highMb * budget.MARGIN_RATIO) + 1, 'under the throttle point, not just the hard limit');
    assert.strictEqual(budget.worstCaseMb(SCAN_CONCURRENCY_DEFAULT, budget.ENGINE_WORKER_HEAP_MB_DEFAULT), newUnit.plannedPeakMb);
    assert.ok(newUnit.hostLeftMb >= 1000, 'at least 1 GB of the 3,910 MB host is left for PostgreSQL, Caddy, the OS and the build');
    assert.strictEqual(budget.HOST_RAM_MB, 3910);
  });

  it('the unit file carries the same numbers and says both budgets', () => {
    assert.match(unit, new RegExp(`^Environment=NODE_OPTIONS=--max-old-space-size=${budget.WEB_HEAP_MB}$`, 'm'));
    assert.strictEqual(mb(/^MemoryMax=(\S+)$/m.exec(unit)[1]), budget.UNIT_MEMORY_MAX_MB);
    assert.strictEqual(mb(/^MemoryHigh=(\S+)$/m.exec(unit)[1]), budget.UNIT_MEMORY_HIGH_MB);
    assert.match(unit, /^OOMPolicy=continue$/m);
    assert.match(unit, /new unit \(this file\)[\s\S]*2240 MB/);
    assert.match(unit, /old unit \(1536M\/2G/);
    assert.ok(budget.UNIT_MEMORY_HIGH_MB < budget.UNIT_MEMORY_MAX_MB);
  });

  it('the override is catalogued and the static ceiling holds', () => {
    assert.match(fs.readFileSync(lib('env-catalogue.js'), 'utf8'), /GATETEST_ENGINE_WORKER_HEAP_MB/);
    assert.ok(budget.maxWorkerHeapMb(2) >= budget.ENGINE_WORKER_HEAP_MB_DEFAULT);
    assert.strictEqual(runner.resolveWorkerHeapMb(undefined, {}, { childHeapMb: 9999 }), budget.ENGINE_WORKER_HEAP_MB_DEFAULT);
    assert.strictEqual(scanConcurrency({}), 2);
  });

  it('/api/platform-status reports the plan and whether the unit is applied; start-up reads it; orphaned job dirs are swept', () => {
    const route = fs.readFileSync(path.resolve(__dirname, '..', 'website', 'app', 'api', 'platform-status', 'route.ts'), 'utf8');
    assert.match(route, /memory: readMemoryBudget\(\)/);
    assert.match(route, /unitApplied: m\.unitApplied/);
    assert.match(fs.readFileSync(path.resolve(__dirname, '..', 'website', 'instrumentation.ts'), 'utf8'), /liveMemoryBudget\(\)/);
    const dir = makeTempDir('gt-sweep-');
    const old = path.join(dir, `gatetest-job-${Date.now() - 2 * 3600000}-abc`); const fresh = path.join(dir, `gatetest-job-${Date.now()}-def`); const other = path.join(dir, 'unrelated');
    for (const d of [old, fresh, other]) fs.mkdirSync(d);
    assert.strictEqual(live.sweepOrphanJobDirs({ dir, now: Date.now() - 3 * 3600000 }), 0, 'control: nothing is older than an hour yet');
    assert.strictEqual(live.sweepOrphanJobDirs({ dir }), 1);
    assert.ok(!fs.existsSync(old) && fs.existsSync(fresh) && fs.existsSync(other));
  });
});

describe('D: the child is isolated: environment and lifetime', () => {
  const { RESERVED } = require(lib('secrets/reserved.js'));
  // Derived from the reserved list (the secrets panel's own inventory), plus the payment, git-host, AI and operations
  // names that list does not carry. The env catalogue has no secret flag to derive from, so this tail is a hand list.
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

  it('the web process exiting kills its children (their group), and a child whose parent is SIGKILLed exits on its own', async () => {
    const dir = makeTempDir('gt-oom-life-');
    const script = path.join(dir, 'parent.js');
    fs.writeFileSync(script, `const { spawn } = require('child_process');
const mode = process.argv[2];
const r = require(${JSON.stringify(lib('cli-engine-runner.js'))});
const hang = ${JSON.stringify("process.stdin.resume(); require('fs').writeSync(3, JSON.stringify({ type: 'ready' }) + '\\n'); setInterval(() => {}, 1000);")};
const file = require('path').join(${JSON.stringify(dir)}, 'hang.js');
require('fs').writeFileSync(file, mode === 'exit' ? hang : require('fs').readFileSync(${JSON.stringify(lib('engine-child.js'))}, 'utf8').replace("require('./cli-engine-runner.js')", "{ runFullEngine() {} }"));
const c = spawn(process.execPath, [file, '--engine-child'], { stdio: ['pipe', 'ignore', 'ignore', 'pipe'], detached: true });
r.engineChildCount();
globalThis[Symbol.for('gatetest.engine-children')].add(c);
c.stdio[3].once('data', () => {
  console.log('PID ' + c.pid);
  if (mode === 'sigkill') process.kill(process.pid, 'SIGKILL'); else process.exit(0);
});
`);
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (const mode of ['exit', 'sigkill']) {
      const r = spawnSync(process.execPath, [script, mode], { encoding: 'utf8', timeout: 30000 });
      if (!/PID/.test(r.stdout)) throw new Error('parent said: ' + r.stdout + r.stderr);
      const pid = Number(/PID (\d+)/.exec(r.stdout)[1]);
      let waited = 0;
      while (alive(pid) && waited < 5000) { await new Promise((res) => setTimeout(res, 100)); waited += 100; }
      assert.strictEqual(alive(pid), false, `${mode}: the engine child must not outlive its parent`);
    }
  });

  it('the real child asks the kernel to kill it first, ignores SIGTERM, ends when stdin closes, and reports its memory (pinned)', () => {
    const src = fs.readFileSync(lib('engine-child.js'), 'utf8');
    assert.match(src, /oom_score_adj/);
    assert.match(src, /process\.on\('SIGTERM'/);
    assert.match(src, /process\.stdin\.on\('end'/);
    assert.match(src, /type: 'mem'/);
    assert.doesNotMatch(src, /process\.send\(/, 'no IPC channel: a message cannot be parsed before its length is bounded');
  });
});

describe('E: the diff trace is bounded', () => {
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

describe('F: the deploy keeps the installed web unit equal to the checkout', () => {
  const script = path.resolve(__dirname, '..', 'scripts', 'deploy', 'sync-units.sh');
  const deploy = fs.readFileSync(path.resolve(__dirname, '..', 'scripts', 'deploy', 'deploy-on-box.sh'), 'utf8');

  function box(installed) {
    const root = makeTempDir('gt-units-');
    const app = path.join(root, 'app'); const sd = path.join(root, 'systemd');
    fs.mkdirSync(path.join(app, 'infra', 'systemd'), { recursive: true });
    fs.mkdirSync(sd);
    fs.copyFileSync(path.resolve(__dirname, '..', 'infra', 'systemd', 'gatetest-web.service'), path.join(app, 'infra', 'systemd', 'gatetest-web.service'));
    if (installed !== null) fs.writeFileSync(path.join(sd, 'gatetest-web.service'), installed);
    const log = path.join(root, 'systemctl.log');
    const fake = path.join(root, 'systemctl');
    fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\n`, { mode: 0o755 });
    const run = (mode, env = {}) => spawnSync('bash', [script, mode], { encoding: 'utf8', env: { PATH: process.env.PATH, GATETEST_APP_DIR: app, SYNC_UNITS_DIR: sd, SYNC_UNITS_SYSTEMCTL: fake, SYNC_UNITS_OWNER: '', ...env } });
    return { run, sd, log, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []) };
  }

  it('same file: nothing installed, no reload (control)', () => {
    const b = box(fs.readFileSync(path.resolve(__dirname, '..', 'infra', 'systemd', 'gatetest-web.service'), 'utf8'));
    assert.strictEqual(b.run('check').status, 0);
    assert.strictEqual(b.run('apply', { SYNC_UNITS_ALLOW_NONROOT: '1' }).status, 0);
    assert.deepStrictEqual(b.calls(), []);
  });

  it('different file: check says so (10), apply installs it and reloads exactly once, and a second apply does nothing', () => {
    const b = box('[Service]\nMemoryMax=2G\n');
    const c = b.run('check');
    assert.strictEqual(c.status, 10);
    assert.match(c.stdout, /differs: .*gatetest-web\.service/);
    assert.strictEqual(b.run('apply', { SYNC_UNITS_ALLOW_NONROOT: '1' }).status, 0);
    assert.strictEqual(fs.readFileSync(path.join(b.sd, 'gatetest-web.service'), 'utf8'), fs.readFileSync(path.resolve(__dirname, '..', 'infra', 'systemd', 'gatetest-web.service'), 'utf8'));
    assert.deepStrictEqual(b.calls(), ['daemon-reload']);
    assert.strictEqual(b.run('apply', { SYNC_UNITS_ALLOW_NONROOT: '1' }).status, 0);
    assert.deepStrictEqual(b.calls(), ['daemon-reload'], 'idempotent: still one reload');
  });

  it('a missing installed unit is installed; a non-root user is told, with exit 11 and the old unit untouched', () => {
    const none = box(null);
    assert.strictEqual(none.run('apply', { SYNC_UNITS_ALLOW_NONROOT: '1' }).status, 0);
    assert.ok(fs.existsSync(path.join(none.sd, 'gatetest-web.service')));
    if (process.getuid && process.getuid() !== 0) {
      const b = box('old\n');
      const r = b.run('apply');
      assert.strictEqual(r.status, 11);
      assert.match(r.stderr, /only root may change unit files/);
      assert.strictEqual(fs.readFileSync(path.join(b.sd, 'gatetest-web.service'), 'utf8'), 'old\n');
      assert.deepStrictEqual(b.calls(), []);
    }
  });

  it('systemd-analyze, when the box has it, must accept the unit before anything is installed; a refusal leaves the old unit', () => {
    const b = box('old\n');
    const root = path.dirname(b.log);
    const bad = path.join(root, 'analyze-bad'); const good = path.join(root, 'analyze-good');
    fs.writeFileSync(bad, '#!/bin/sh\necho "bad unit" >&2\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(good, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const refused = b.run('apply', { SYNC_UNITS_ALLOW_NONROOT: '1', SYNC_UNITS_ANALYZE: bad });
    assert.strictEqual(refused.status, 12);
    assert.match(refused.stderr, /refused .*nothing was installed/);
    assert.strictEqual(fs.readFileSync(path.join(b.sd, 'gatetest-web.service'), 'utf8'), 'old\n');
    assert.deepStrictEqual(b.calls(), []);
    assert.strictEqual(b.run('apply', { SYNC_UNITS_ALLOW_NONROOT: '1', SYNC_UNITS_ANALYZE: good }).status, 0, 'control: an accepted unit is installed');
    assert.deepStrictEqual(b.calls(), ['daemon-reload']);
  });

  it('a failing reload fails the apply loudly (12) and the deploy stops before the restart', () => {
    const b = box('old\n');
    fs.writeFileSync(path.join(path.dirname(b.log), 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    assert.strictEqual(b.run('apply', { SYNC_UNITS_ALLOW_NONROOT: '1' }).status, 12);
    assert.ok(deploy.indexOf('step units') !== -1 && deploy.indexOf('step units') < deploy.indexOf('step drain'), 'the unit sync runs before the drain');
    assert.ok(deploy.indexOf('step units') < deploy.indexOf('step restart'), 'and before the restart');
    assert.match(deploy, /installing the checkout's unit files failed \(exit \$UNITS_RC\); nothing is restarted, the old unit stays" >&2; exit 22/);
    assert.match(deploy, /units: NOT CHECKED - the installed web unit differs/);
  });
});

describe('G. the customer-facing allowlist keeps the engine reasons (merge of #10043 with this change)', () => {
  const copy = require(lib('not-checked-copy.js'));
  it('every authored engine reason reaches the customer whole, in each reader', () => {
    for (const [reason, { text }] of Object.entries(budget.ENGINE_REASONS)) {
      assert.strictEqual(copy.customerReason(text, undefined, 'failed'), text, reason);
      assert.strictEqual(copy.customerFailure(text), text, reason);
      assert.strictEqual(copy.customerScanSummary(text), text, reason);
    }
    assert.match(copy.customerFailure(budget.ENGINE_REASONS[budget.OUT_OF_MEMORY_NOT_CHECKED].text), /ran out of memory on this repository, so it was not checked\. This is not a finding in your code\.$/);
  });
  it('control: raw engine text still does not pass (it becomes the authored failure sentence)', () => {
    assert.notStrictEqual(copy.customerFailure('FATAL ERROR: Reached heap limit at /opt/gatetest/x.js'), 'FATAL ERROR: Reached heap limit at /opt/gatetest/x.js');
    assert.ok(!/\/opt\//.test(copy.customerFailure('FATAL ERROR: Reached heap limit at /opt/gatetest/x.js')));
  });
});

describe('free scans are never starved by queue scans (preview 22-45 s empty 200s, 2026-11-24)', () => {
  const two = () => ({ childHeapMb: 64, concurrent: 2, webRssMb: 500, cgroupHighMb: 2560, cgroupMaxMb: 2816 });
  const holder = (extra = {}) => runner.runFullEngineInChild({ fileContents: SMALL, lane: 'hang', threadPlan: two, threadKillGraceMs: 100, deadlineMs: Date.now() + 1500, ...extra });
  const settled = (p) => p.then((r) => ({ r }), (e) => ({ e }));

  it('the lane limit is one definition: queue stops one short of two or more, one slot is shared', () => {
    assert.strictEqual(budget.laneChildLimit(2, false), 1);
    assert.strictEqual(budget.laneChildLimit(2, true), 2);
    assert.strictEqual(budget.laneChildLimit(1, false), 1, 'control: one slot cannot be reserved');
    assert.strictEqual(budget.laneChildLimit(4, false), 3);
    assert.ok(budget.ENGINE_REASONS['engine:busy'] && budget.ENGINE_REASONS['engine:busy'].terminal === false);
  });

  it('a queue scan holding a slot leaves the second free for a visitor: the free scan runs, promptly, with modules', async () => {
    await withFakeChild(FAKE, async () => {
      const held = settled(holder()); // the queue's child, never ends before the deadline
      await new Promise((r) => setTimeout(r, 300));
      assert.strictEqual(runner.laneChildCount(false), 1);
      const t0 = Date.now();
      const free = await quiet(() => runner.runFullEngineInChild({ fileContents: SMALL, lane: 'fine', threadPlan: two, interactive: true, deadlineMs: Date.now() + 12000 }));
      assert.ok(Date.now() - t0 < 3000, `ran in the reserved slot, took ${Date.now() - t0} ms`);
      assert.ok(free.modules.length > 0, 'a real result with modules, not an empty one');
      await held;
    });
  });

  it('a second QUEUE scan waits for the first (never takes the visitor slot) and is busy at its deadline, not hung', async () => {
    await withFakeChild(FAKE, async () => {
      const held = settled(holder());
      await new Promise((r) => setTimeout(r, 300));
      const t0 = Date.now();
      const second = await settled(quiet(() => runner.runFullEngineInChild({ fileContents: SMALL, lane: 'fine', threadPlan: two, deadlineMs: Date.now() + 700 })));
      assert.strictEqual(second.e && second.e.engineReason, 'engine:busy');
      assert.ok(Date.now() - t0 < 2000, `bounded by its deadline, took ${Date.now() - t0} ms`);
      assert.strictEqual(runner.laneChildCount(false), 1, 'it never started a child');
      await held;
    });
  });

  it('with EVERY slot held a free scan returns busy within its deadline instead of waiting forever (control: unbounded wait was the bug)', async () => {
    await withFakeChild(FAKE, async () => {
      const a = settled(holder());
      const b = settled(holder({ interactive: true }));
      await new Promise((r) => setTimeout(r, 300));
      assert.strictEqual(runner.engineChildCount(), 2);
      const t0 = Date.now();
      const free = await settled(quiet(() => runner.runFullEngineInChild({ fileContents: SMALL, lane: 'fine', threadPlan: two, interactive: true, deadlineMs: Date.now() + 600 })));
      assert.strictEqual(free.e && free.e.engineReason, 'engine:busy');
      assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
      assert.strictEqual(runner.engineChildCount(), 2, 'no third child was started');
      await a; await b;
    });
  });

  it('a spent budget never starts a child, with or without a held slot; an idle box with budget starts one (control)', async () => {
    await withFakeChild(FAKE, async () => {
      for (const deadlineMs of [Date.now() - 5, Date.now()]) {
        const r = await settled(quiet(() => runner.runFullEngineInChild({ fileContents: SMALL, lane: 'fine', threadPlan: two, interactive: true, deadlineMs })));
        assert.strictEqual(r.e && r.e.engineReason, 'engine:busy', `deadline ${deadlineMs - Date.now()} ms`);
      }
      const spent = await settled(quiet(() => runner.runFullEngineInChild({ fileContents: SMALL, lane: 'fine', threadHeapMb: 64, deadlineMs: Date.now() - 5 })));
      assert.strictEqual(spent.e && spent.e.engineReason, 'engine:busy', 'also with a pinned heap');
      const idle = await quiet(() => runner.runFullEngineInChild({ fileContents: SMALL, lane: 'fine', threadPlan: two, interactive: true, deadlineMs: Date.now() + 12000 }));
      assert.ok(idle.modules.length > 0, 'control: an idle box still returns modules');
    });
  });
});

describe('an empty free run is never an ok:true answer', () => {
  const free = require(lib('free-suite.js'));
  const busy = { modules: [], engineMeta: { gateStatus: 'NOT_CHECKED', engineReason: 'engine:busy', notCheckedReason: 'engine:busy' } };
  const budgetCut = { modules: [], engineMeta: { gateStatus: 'NOT_CHECKED' } };
  const real = { modules: [{ name: 'a' }, { name: 'b' }, { name: 'c' }], engineMeta: { gateStatus: 'PASSED' } };

  it('names busy and budget, and is silent on a real 3-module result (control)', () => {
    assert.strictEqual(free.emptyRunReasonOf(busy), 'busy');
    assert.strictEqual(free.emptyRunReasonOf(budgetCut), 'budget');
    assert.strictEqual(free.emptyRunReasonOf(real), null);
  });

  it('the preview poll answers 503 not_checked with Retry-After; the playground sends the busy error; the page sentence exists', () => {
    const shape = fs.readFileSync(path.resolve(__dirname, '..', 'website/app/lib/preview-result-shape.ts'), 'utf8');
    const poll = fs.readFileSync(path.resolve(__dirname, '..', 'website/app/api/scan/request/[id]/route.ts'), 'utf8');
    assert.match(shape, /emptyRunReasonOf\(result\)/);
    assert.match(shape, /status: 503/);
    assert.match(shape, /code: "not_checked"/);
    assert.match(shape, /scanErrorView\("busy"\)\.sentence/);
    assert.match(poll, /"Retry-After": "30"/);
    // The worker's lane (queue, not the web process) runs the preview now, so only the stream keeps the interactive lane.
    const stream = fs.readFileSync(path.resolve(__dirname, '..', 'website/app/api/playground/scan/stream/route.ts'), 'utf8');
    assert.match(stream, /emptyRunReasonOf\(engine\)/);
    assert.match(stream, /scanErrorEvent\("busy"\)/);
    assert.match(stream, /interactive: true/);
    const view = require(lib('scan-error.js')).scanErrorView('busy');
    assert.strictEqual(view.code, 'busy');
    assert.strictEqual(view.retry, true);
    assert.match(view.sentence, /Not checked: nothing was scanned because our scanners are busy, so try again in a minute\./);
  });
});
