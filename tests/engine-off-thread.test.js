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
 *   4. The loop stays free: lag during the off-thread run is a fraction of the
 *      lag of the same input in-process (a ratio, never a wall clock), and the
 *      in-process run proves the fixture blocks at all (positive control).
 *   5. process.exitCode, the thread, and the workspace are left clean.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isMainThread } = require('node:worker_threads');

const lib = (f) => path.resolve(__dirname, '..', 'website', 'app', 'lib', f);
const runner = require(lib('cli-engine-runner.js'));
const { runWithTrust, runWithSuppressedCarried } = require('../src/core/trust-context.js');
const { makeTempDir } = require('./helpers/tmp-dir');

const { runFullEngine, runFullEngineOffThread, resolveEngineThreadScript } = runner;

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
 * A file set the engine takes seconds on: this repository's own engine sources
 * (real code, not synthetic repetition, which the engine skips through quickly).
 */
function sourceFiles(limit) {
  const root = path.resolve(__dirname, '..');
  const out = [{ path: 'package.json', content: '{"name":"big","version":"1.0.0"}\n' }];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
      if (out.length > limit) return;
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.name.endsWith('.js')) out.push({ path: rel, content: fs.readFileSync(path.join(root, rel), 'utf8') });
    }
  };
  walk('src');
  return out;
}

/** Longest gap (ms) between 10 ms timer ticks on the main thread while `work()` runs. */
async function lagDuring(work) {
  let max = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    max = Math.max(max, now - last - 10);
    last = now;
  }, 10);
  try {
    await work();
    // A loop held until the very end records its gap only when the next timer fires.
    await new Promise((resolve) => setTimeout(resolve, 60));
  } finally {
    clearInterval(timer);
  }
  return max;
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

  it('a worker that dies after it started rejects instead of passing', async () => {
    // Stand in a worker script that announces itself, then dies the way an out-of-memory worker does.
    const dir = makeTempDir('gt-offthread-die-');
    const fake = path.join(dir, 'engine-thread.js');
    fs.writeFileSync(fake, "const { parentPort } = require('worker_threads'); parentPort.postMessage({ type: 'ready' }); process.exit(7);\n");
    const real = fs.existsSync;
    const script = resolveEngineThreadScript();
    fs.existsSync = (p) => (p === script ? false : real(p));
    // Point the resolver at the fake through the cwd candidate.
    const cwd = process.cwd();
    fs.mkdirSync(path.join(dir, 'app', 'lib'), { recursive: true });
    fs.renameSync(fake, path.join(dir, 'app', 'lib', 'engine-thread.js'));
    process.chdir(dir);
    try {
      await assert.rejects(runFullEngineOffThread(base()), /engine worker thread ended before finishing: exited with code 7/);
    } finally {
      process.chdir(cwd);
      fs.existsSync = real;
    }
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

  it('event-loop lag during the run is a fraction of the in-process lag (ratio, not a clock)', { timeout: 120000 }, async () => {
    const files = sourceFiles(300);
    const run = (fn) => fn({ fileContents: files, suite: 'quick', workspaceParent: makeTempDir('gt-offthread-lag-') });
    const inProcLag = await lagDuring(() => run(runFullEngine));
    const offLag = await lagDuring(() => run(runFullEngineOffThread));
    // Positive control: this input really does hold the loop in-process. Without it the test below says nothing.
    assert.ok(inProcLag >= 100, `control: the fixture must block the loop in-process (saw ${inProcLag.toFixed(0)} ms)`);
    assert.ok(offLag * 4 < inProcLag, `off-thread lag ${offLag.toFixed(0)} ms must be under a quarter of in-process lag ${inProcLag.toFixed(0)} ms`);
  });
});
