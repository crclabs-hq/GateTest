'use strict';

/**
 * A scan-side failure never takes down, or runs inside, the web process (measured 2026-11-22: 61 aborts in 24 h, every
 * scan in flight lost each time). Pinned, each with its control:
 *   A. the engine runs in a child PROCESS (a thread limit cannot promise it: a large single allocation aborts the whole
 *      process on this Node). Every way the child can fail to answer is NOT CHECKED with its own reason and the engine is
 *      never invoked in this process: out of memory, SIGKILL, abort, SIGSEGV, deadline, a binary that will not start,
 *      malformed or oversized answers. The queue retries only the transient reasons.
 *   B. nothing large travels the IPC channel: the files are written by the parent, the result comes back as a capped file.
 *   C. the sum of the limits fits the unit, from the one set of constants, with the result-parse term; the live limits of
 *      the box are read and clamp the child heap (the unit file is installed by bootstrap, not by a deploy).
 *   D. the child's environment and lifetime. E. the diff trace is bounded. F. the unit sync of the deploy.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const lib = (f) => path.resolve(__dirname, '..', 'website', 'app', 'lib', f);
const budget = require(lib('scan-memory-budget.js'));
const live = require(lib('scan-memory-live.js'));
const runner = require(lib('cli-engine-runner.js'));
const { scanConcurrency, SCAN_CONCURRENCY_DEFAULT, isTerminalScanResult } = require(lib('scan-queue-store.js'));
const { changedLines, ALL, TRACE_MAX_BYTES } = require(lib('changed-lines.js'));
const { makeTempDir } = require('./helpers/tmp-dir');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { GateTest } = require('../src/index.js');

const SMALL = [{ path: 'package.json', content: '{"name":"x","version":"1.0.0"}\n' }, { path: 'index.js', content: 'module.exports = 1;\n' }];

/**
 * Stand-in engine children (the real one is website/app/lib/engine-child.js; same protocol): they wait for the job, then
 * act by the first file's name. They write a result file the way the real child does.
 */
const FAKE = `process.on('disconnect', () => process.exit(1));
const fs = require('fs');
const send = (m, cb) => process.send(m, undefined, undefined, cb);
const goodResult = (job) => ({ modules: [{ name: 'm', status: 'passed', checks: 1, issues: 0, duration: 1 }], totalIssues: 0, duration: 1, engine: 'cli', engineMeta: { lane: job.lane, jobKeys: Object.keys(job).sort(), wsFiles: fs.readdirSync(job.preparedWorkspace.root).length } });
const done = (job, text) => { fs.writeFileSync(job.resultPath, text); send({ type: 'done', path: job.resultPath, bytes: Buffer.byteLength(text) }, () => process.exit(0)); };
process.once('message', (job) => {
  const how = job.lane || (fs.readdirSync(job.preparedWorkspace.root).find((f) => f.endsWith('.lane')) || '').replace(/\.lane$/, '');
  if (how === 'oom') { const a = 'y'.repeat(100e6).split(''); process.stdout.write(String(a.length)); }
  if (how === 'sigkill') process.kill(process.pid, 'SIGKILL');
  if (how === 'segv') process.kill(process.pid, 'SIGSEGV');
  if (how === 'abort134') process.exit(134);
  if (how === 'exit3') process.exit(3);
  if (how === 'hang') { setInterval(() => {}, 1000); return; }
  if (how === 'garbage-null') { send(null); setInterval(() => {}, 1000); return; }
  if (how === 'garbage-number') { send(42); setInterval(() => {}, 1000); return; }
  if (how === 'unknown-type') { send({ type: 'surprise' }); setInterval(() => {}, 1000); return; }
  if (how === 'done-null-result') { send({ type: 'done', result: null }); setInterval(() => {}, 1000); return; }
  if (how === 'done-no-path') { send({ type: 'done' }); setInterval(() => {}, 1000); return; }
  if (how === 'done-other-path') { send({ type: 'done', path: '/etc/hosts', bytes: 10 }); setInterval(() => {}, 1000); return; }
  if (how === 'done-lying-bytes') { send({ type: 'done', path: job.resultPath, bytes: job.resultMaxBytes + 1 }); setInterval(() => {}, 1000); return; }
  if (how === 'file-too-big') return done(job, JSON.stringify({ modules: [], totalIssues: 0, pad: 'x'.repeat(job.resultMaxBytes + 10) }));
  if (how === 'file-not-json') return done(job, '{not json');
  if (how === 'file-bad-shape') return done(job, JSON.stringify({ modules: null, totalIssues: 'many' }));
  if (how === 'file-missing') { send({ type: 'done', path: job.resultPath, bytes: 5 }); setInterval(() => {}, 1000); return; }
  if (how === 'error-msg') return send({ type: 'error', name: 'Error', message: 'engine threw' }, () => process.exit(0));
  if (how === 'too-large') return send({ type: 'result-too-large', bytes: 99 }, () => process.exit(0));
  done(job, JSON.stringify(goodResult(job)));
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

const quiet = async (fn) => {
  const e = console.error; const w = console.warn;
  console.error = () => {}; console.warn = () => {};
  try { return await fn(); } finally { console.error = e; console.warn = w; }
};

/** Run the child for `lane` (the fake keys on a `lane` option the runner passes through to the job). */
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

  // reason, the lane the stand-in acts on, extra options. Every row: engine NOT invoked here, answered NOT CHECKED, the
  // reason, and the queue's retry decision.
  const REASONS = [
    ['SIGKILL mid-scan (the kernel OOM killer sends it with no V8 banner)', 'sigkill', {}, 'engine:out-of-memory', true],
    ['exit 134 without the banner and no memory figure', 'abort134', {}, 'engine:crashed', false],
    ['SIGSEGV', 'segv', {}, 'engine:crashed', false],
    ['any other exit code', 'exit3', {}, 'engine:crashed', false],
    ['the engine threw in the child', 'error-msg', {}, 'engine:crashed', false],
    ['the deadline passed (a hung child is killed here)', 'hang', { deadlineMs: Date.now() + 300, threadKillGraceMs: 100 }, 'engine:timeout', true],
    ['a node binary that will not start', 'fine', { threadExecPath: '/nonexistent/node-binary' }, 'engine:could-not-start', false],
    ['the child says its result is too large even trimmed', 'too-large', {}, 'engine:result-too-large', true],
    ['the child announces a result over the cap', 'done-lying-bytes', {}, 'engine:result-too-large', true],
    ['the result file is over the cap (never parsed)', 'file-too-big', { resultMaxBytes: 4096 }, 'engine:result-too-large', true],
  ];
  for (const [name, lane, extra, reason, terminal] of REASONS) {
    it(`${name}: ${reason}, engine not run in the web process, ${terminal ? 'terminal' : 'retried by the queue'}`, async () => {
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
      for (const lane of ['garbage-null', 'garbage-number', 'unknown-type', 'done-null-result', 'done-no-path', 'done-other-path', 'file-not-json', 'file-bad-shape', 'file-missing']) {
        await assert.rejects(runLane(lane), (e) => e.engineReason === 'engine:crashed', lane);
      }
    });
  });

  it('control: a well-formed answer is the result, from a file, and the child never held file text over IPC', async () => {
    await withFakeChild(FAKE, async () => {
      const res = await runLane('fine');
      assert.strictEqual(res.engineMeta.thread, 'process');
      assert.strictEqual(res.engineMeta.wsFiles, 2, 'the parent wrote both files to the workspace');
      assert.ok(!res.engineMeta.jobKeys.includes('fileContents'), `the job carried no file text: ${res.engineMeta.jobKeys}`);
      assert.deepStrictEqual(res.engineMeta.jobKeys.filter((k) => ['preparedWorkspace', 'resultPath', 'resultMaxBytes'].includes(k)).sort(), ['preparedWorkspace', 'resultMaxBytes', 'resultPath']);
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
    assert.doesNotMatch(fs.readFileSync(lib('cli-engine-runner.js'), 'utf8').slice(fs.readFileSync(lib('cli-engine-runner.js'), 'utf8').indexOf('function runFullEngineInChild')), /runFullEngine\(\{/);
  });

  it('the exit classifier: banner, an unsent SIGKILL and an abort near the limit are memory; the rest crashed', () => {
    const heapMb = 100;
    const near = { heapUsed: 70 * 1048576, rss: 200 * 1048576 };
    assert.strictEqual(runner.classifyChildEnd({ code: 134, stderrTail: 'FATAL ERROR: Reached heap limit Allocation failed' }), 'engine:out-of-memory');
    assert.strictEqual(runner.classifyChildEnd({ signal: 'SIGABRT', stderrTail: 'Ineffective mark-compacts near heap limit' }), 'engine:out-of-memory');
    assert.strictEqual(runner.classifyChildEnd({ signal: 'SIGKILL', ours: false }), 'engine:out-of-memory');
    assert.strictEqual(runner.classifyChildEnd({ code: 134, stderrTail: '', mem: near, heapMb }), 'engine:out-of-memory');
    assert.strictEqual(runner.classifyChildEnd({ code: 134, stderrTail: '', mem: { heapUsed: 10 * 1048576, rss: 1 }, heapMb }), 'engine:crashed');
    assert.strictEqual(runner.classifyChildEnd({ signal: 'SIGKILL', ours: true }), 'engine:crashed');
    assert.strictEqual(runner.classifyChildEnd({ signal: 'SIGSEGV' }), 'engine:crashed');
    assert.strictEqual(runner.classifyChildEnd({ code: 1, stderrTail: 'Reached heap limit' }), 'engine:crashed');
  });

  it('the queue: out of memory, too large, time and budget are terminal; could-not-start and crashed retry; others unchanged', () => {
    for (const r of ['engine:out-of-memory', 'engine:result-too-large', 'engine:timeout', 'engine:memory-budget']) assert.strictEqual(isTerminalScanResult({ notCheckedReason: r }, 'm'), true, r);
    for (const r of ['engine:could-not-start', 'engine:crashed']) assert.strictEqual(isTerminalScanResult({ notCheckedReason: r }, 'm'), false, r);
    assert.strictEqual(isTerminalScanResult({ notCheckedReason: 'git-host:server_error' }, 'worker lost'), false, 'control: a transient git-host reason still retries');
  });
});

describe('B: the result is a bounded file, validated before it is believed', () => {
  const base = () => ({ modules: [{ name: 'a', status: 'failed', checks: 1, issues: 300, duration: 1, details: Array.from({ length: 300 }, (_, i) => `finding ${i} `.padEnd(400, 'x')) }], totalIssues: 300, engine: 'cli', findings: Array.from({ length: 400 }, (_, i) => ({ id: i, text: 'y'.repeat(300) })), engineMeta: { ignoreWarnings: ['w'.repeat(5000)], coverage: { treePaths: 'p'.repeat(5000) }, deferred: Array.from({ length: 80 }, (_, i) => `m${i}`) } });

  it('under the cap nothing is cut; over it the cuts are made in the stated order and recorded', () => {
    const size = (r) => Buffer.byteLength(JSON.stringify(r));
    const whole = size(base());
    assert.strictEqual(runner.boundEngineResult(base(), whole + 1).truncated, null);
    // The size after each step, so each cap below sits just above one stage.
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

describe('C: the sum of the limits fits the unit, and the live limits of the box are read', () => {
  const unit = fs.readFileSync(path.resolve(__dirname, '..', 'infra', 'systemd', 'gatetest-web.service'), 'utf8');
  const mb = (v) => (/G$/.test(v) ? parseInt(v, 10) * 1024 : parseInt(v, 10));

  it('slots x child limit + web heap + overhead stays under MemoryMax with the margin', () => {
    assert.strictEqual(SCAN_CONCURRENCY_DEFAULT, 2);
    const worst = budget.worstCaseMb(SCAN_CONCURRENCY_DEFAULT, budget.ENGINE_WORKER_HEAP_MB_DEFAULT);
    assert.ok(worst <= budget.UNIT_MEMORY_MAX_MB * budget.MARGIN_RATIO, `${worst} MB must fit`);
    assert.strictEqual(runner.resolveWorkerHeapMb(undefined, {}, { childHeapMb: 9999 }), budget.ENGINE_WORKER_HEAP_MB_DEFAULT);
  });

  it('an operator override can never exceed the room at the configured slots', () => {
    for (const slots of [1, 2, 3, 4]) {
      const mx = budget.maxWorkerHeapMb(slots);
      assert.ok(budget.worstCaseMb(slots, mx) <= budget.UNIT_MEMORY_MAX_MB * budget.MARGIN_RATIO, `${slots} slots`);
      const got = runner.resolveWorkerHeapMb(undefined, { GATETEST_ENGINE_WORKER_HEAP_MB: '100000', GATETEST_SCAN_CONCURRENCY: String(slots) }, { childHeapMb: 99999 });
      assert.strictEqual(got, Math.min(100000, mx));
    }
    assert.strictEqual(runner.resolveWorkerHeapMb(undefined, { GATETEST_ENGINE_WORKER_HEAP_MB: '256' }, { childHeapMb: 9999 }), 256, 'control: a smaller override is honoured');
    assert.strictEqual(scanConcurrency({}), 2);
  });

  it('the unit file carries the same numbers', () => {
    assert.match(unit, new RegExp(`^Environment=NODE_OPTIONS=--max-old-space-size=${budget.WEB_HEAP_MB}$`, 'm'));
    assert.strictEqual(mb(/^MemoryMax=(\S+)$/m.exec(unit)[1]), budget.UNIT_MEMORY_MAX_MB);
    assert.strictEqual(mb(/^MemoryHigh=(\S+)$/m.exec(unit)[1]), budget.UNIT_MEMORY_HIGH_MB);
    assert.match(unit, /^OOMPolicy=continue$/m);
    assert.ok(budget.UNIT_MEMORY_HIGH_MB < budget.UNIT_MEMORY_MAX_MB);
  });

  it('the override is catalogued', () => {
    assert.match(fs.readFileSync(lib('env-catalogue.js'), 'utf8'), /GATETEST_ENGINE_WORKER_HEAP_MB/);
  });

  it('the cgroup reader: v2 number, "max", v1 number and its unlimited sentinel, absent files, not Linux', () => {
    const files = (map) => (p) => { if (p in map) return map[p]; throw new Error('ENOENT'); };
    assert.deepStrictEqual(budget.readCgroupMaxMb({ platform: 'linux', readFile: files({ '/sys/fs/cgroup/memory.max': '2147483648\n' }) }), { mb: 2048, source: 'cgroup-v2' });
    assert.strictEqual(budget.readCgroupMaxMb({ platform: 'linux', readFile: files({ '/sys/fs/cgroup/memory.max': 'max\n' }) }).mb, null);
    assert.deepStrictEqual(budget.readCgroupMaxMb({ platform: 'linux', readFile: files({ '/sys/fs/cgroup/memory/memory.limit_in_bytes': '3221225472' }) }), { mb: 3072, source: 'cgroup-v1' });
    assert.strictEqual(budget.readCgroupMaxMb({ platform: 'linux', readFile: files({ '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712' }) }).mb, null);
    assert.strictEqual(budget.readCgroupMaxMb({ platform: 'linux', readFile: files({}) }).source, 'unreadable');
    assert.strictEqual(budget.readCgroupMaxMb({ platform: 'darwin', readFile: files({}) }).source, 'not-linux');
  });

  it('the live budget: holds on the unit as installed, clamps on the old unit, floors to engine:memory-budget, not_checked when unreadable', () => {
    const logs = [];
    const mk = (cgroupBytes, heapMb, extra = {}) => live.liveMemoryBudget({ fresh: true, slots: 2, platform: 'linux', readFile: () => String(cgroupBytes), heapLimitBytes: heapMb * 1048576, env: {}, log: (m) => logs.push(m), ...extra });
    const fits = mk(3072 * 1048576, 768);
    assert.deepStrictEqual([fits.holds, fits.childHeapMb, fits.cgroupMaxMb, fits.webHeapLimitMb, fits.slots], [true, 704, 3072, 768, 2]);
    assert.strictEqual(logs.length, 0, 'control: a box that holds says nothing');
    const old = mk(2048 * 1048576, 512);
    assert.strictEqual(old.holds, false);
    assert.ok(old.childHeapMb >= budget.MIN_CHILD_HEAP_MB && old.childHeapMb < 704, `clamped to ${old.childHeapMb}`);
    assert.ok(budget.worstCaseMb(2, old.childHeapMb) - 768 + 512 <= 2048 * budget.MARGIN_RATIO + 1, 'the clamped sum fits the live limit');
    assert.match(logs[0], /do not hold the configured budget/);
    const tiny = mk(2048 * 1048576, 1500);
    assert.deepStrictEqual([tiny.holds, tiny.childHeapMb], [false, 0]);
    const unknown = mk('max', 768);
    assert.deepStrictEqual([unknown.holds, unknown.childHeapMb], ['not_checked', 704]);
    assert.strictEqual(live.liveMemoryBudget({ fresh: true, slots: 2, platform: 'darwin', env: {}, log: () => {} }).holds, 'not_checked');
    assert.strictEqual(mk(3072 * 1048576, 768, { env: { GATETEST_ENGINE_WORKER_HEAP_MB: '512' } }).childHeapMb, 512, 'a smaller override is honoured');
  });

  it('a box that cannot give a child the minimum reports engine:memory-budget and runs nothing', async () => {
    const KEY = Symbol.for('gatetest.scan-memory-live');
    const saved = globalThis[KEY];
    globalThis[KEY] = { cgroupMaxMb: 2048, webHeapLimitMb: 1500, childHeapMb: 0, slots: 2, holds: false };
    const spy = spyEngineInProcess();
    try {
      await assert.rejects(quiet(() => runner.runFullEngineInChild({ fileContents: SMALL, suite: 'quick' })), (e) => e.engineReason === 'engine:memory-budget');
    } finally { spy.restore(); if (saved === undefined) delete globalThis[KEY]; else globalThis[KEY] = saved; }
    assert.strictEqual(spy.calls.n, 0);
    assert.strictEqual(isTerminalScanResult({ notCheckedReason: 'engine:memory-budget' }, 'm'), true);
  });

  it('/api/platform-status reports the budget and instrumentation reads it at start-up', () => {
    const route = fs.readFileSync(path.resolve(__dirname, '..', 'website', 'app', 'api', 'platform-status', 'route.ts'), 'utf8');
    assert.match(route, /memory: readMemoryBudget\(\)/);
    assert.match(fs.readFileSync(path.resolve(__dirname, '..', 'website', 'instrumentation.ts'), 'utf8'), /liveMemoryBudget\(\)/);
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
      const r = spawnSync(process.execPath, [script, mode], { encoding: 'utf8', timeout: 30000 });
      if (!/PID/.test(r.stdout)) throw new Error('parent said: ' + r.stdout + r.stderr);
      const pid = Number(/PID (\d+)/.exec(r.stdout)[1]);
      let waited = 0;
      while (alive(pid) && waited < 5000) { await new Promise((res) => setTimeout(res, 100)); waited += 100; }
      assert.strictEqual(alive(pid), false, `${mode}: the engine child must not outlive its parent`);
    }
  });

  it('the real child asks the kernel to kill it first, exits when its channel closes, and reports its memory (pinned)', () => {
    const src = fs.readFileSync(lib('engine-child.js'), 'utf8');
    assert.match(src, /oom_score_adj/);
    assert.match(src, /process\.on\('disconnect'/);
    assert.match(src, /type: 'mem'/);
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
