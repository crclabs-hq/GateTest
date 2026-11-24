'use strict';

/**
 * A hosted engine child that dies of memory while ONE module is in flight must not take every other module's result
 * with it. runFullEngineInChild retries once without the module the child's own progress events name, and reports that
 * module NOT CHECKED ("out of memory"): never a pass, never a failed scan when everything else completed.
 *   A. OOM in module X, retry succeeds: partial result, X not checked, the rest present, the retry skipped X.
 *   B. a second OOM, or an OOM with no module in flight: rejects engine:out-of-memory (an honest not-checked), once.
 *   C. the partial result reads as partial in the verdict (crashed list, no green tick), never as a clean pass.
 *   D. controls: a child that does not die is untouched (one attempt, no outOfMemory note); other failures are not retried.
 * The child is injected as a stand-in with the real wire protocol (see tests/scan-oom-isolation.test.js).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const lib = (f) => path.resolve(__dirname, '..', 'website', 'app', 'lib', f);
const live = require(lib('scan-memory-live.js'));
const runner = require(lib('cli-engine-runner.js'));
const verdict = require(lib('gate-verdict.js'));
const { makeTempDir } = require('./helpers/tmp-dir');

const SMALL = [{ path: 'package.json', content: '{"name":"x","version":"1.0.0"}\n' }, { path: 'index.js', content: 'module.exports = 1;\n' }];

const FAKE = `const fs = require('fs');
const send = (m) => fs.writeSync(3, JSON.stringify(m) + '\\n');
const env = (name, ms) => ({ name, status: 'passed', checks: 1, issues: 0, duration: ms });
const dieOfMemory = (job, name) => {
  send({ type: 'progress', name, mem: { heapUsed: 1, rss: 1 } });
  send({ type: 'mem', mem: { heapUsed: Math.floor(job.heapMb * 1048576 * 0.95), rss: 1 } });
  process.kill(process.pid, 'SIGKILL');
};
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
  fs.appendFileSync(job.attemptsFile, JSON.stringify({ lane: job.lane, skip: job.skipModules || [], modules: job.modules || null }) + '\\n');
  const skip = [...(job.skipModules || []), ...(Array.isArray(job.modules) && !job.modules.includes('heavy') ? ['heavy'] : [])];
  const ran = ['alpha', 'beta'];
  for (const n of ran) { send({ type: 'progress', name: n, mem: { heapUsed: 1, rss: 1 } }); send({ type: 'module', envelope: env(n, 5), mem: { heapUsed: 1, rss: 1 } }); }
  if (job.lane === 'never-started') { send({ type: 'mem', mem: { heapUsed: Math.floor(job.heapMb * 1048576 * 0.95), rss: 1 } }); process.kill(process.pid, 'SIGKILL'); }
  if (job.lane === 'crash-in-module') { send({ type: 'progress', name: 'heavy', mem: { heapUsed: 1, rss: 1 } }); process.exit(3); }
  if (!skip.includes('heavy') && job.lane !== 'fine') dieOfMemory(job, 'heavy');
  if (job.lane === 'oom-twice') dieOfMemory(job, 'gamma');
  const modules = [...ran.map((n) => env(n, 5)), ...(skip.includes('heavy') ? [] : [env('heavy', 9)])];
  const text = JSON.stringify({ modules, totalIssues: 0, duration: 1, engine: 'cli', engineMeta: { gateStatus: 'PASSED', skip } });
  fs.writeFileSync(job.resultPath, text);
  send({ type: 'done', path: job.resultPath, bytes: Buffer.byteLength(text) });
  process.exit(0);
});
send({ type: 'ready' });
`;

async function withFakeChild(fn) {
  const dir = makeTempDir('gt-oom-partial-');
  fs.mkdirSync(path.join(dir, 'app', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app', 'lib', 'engine-child.js'), FAKE);
  const real = fs.existsSync;
  const script = runner.resolveEngineChildScript();
  const cwd = process.cwd();
  fs.existsSync = (p) => (p === script ? false : real(p));
  process.chdir(dir);
  live.setPlanOverrideForTests(() => ({ childHeapMb: 64, concurrent: 2, webRssMb: 500, cgroupHighMb: 2560, cgroupMaxMb: 2816, plannedPeakMb: 0, slots: 2, holds: true, unitApplied: true }));
  try { return await fn(dir); } finally {
    live.setPlanOverrideForTests(null);
    process.chdir(cwd);
    fs.existsSync = real;
  }
}

const quiet = async (fn) => {
  const e = console.error; const w = console.warn;
  console.error = () => {}; console.warn = () => {};
  try { return await fn(); } finally { console.error = e; console.warn = w; }
};

const attemptsOf = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

function run(dir, lane, extra = {}) {
  const attemptsFile = path.join(dir, `attempts-${lane}.jsonl`);
  fs.writeFileSync(attemptsFile, '');
  const seen = [];
  const p = quiet(() => runner.runFullEngineInChild({ fileContents: SMALL, lane, attemptsFile, threadHeapMb: 64, onModuleEnd: (e) => seen.push(e.name), ...extra }));
  return { p, attemptsFile, seen };
}

describe('A: an out-of-memory module is skipped once and reported NOT CHECKED, the rest stands', () => {
  it('OOM in `heavy`, then a retry without it: partial result, heavy not checked "out of memory"', async () => {
    await withFakeChild(async (dir) => {
      const r = run(dir, 'oom-then-ok');
      const res = await r.p;
      const attempts = attemptsOf(r.attemptsFile);
      assert.strictEqual(attempts.length, 2, 'exactly one retry');
      assert.deepStrictEqual(attempts[0].skip, []);
      assert.deepStrictEqual(attempts[1].skip, ['heavy'], 'the retry skips the module that was in flight');
      const names = res.modules.map((m) => m.name);
      assert.deepStrictEqual(names, ['alpha', 'beta', 'heavy'], 'the two completed modules stand, heavy is listed once');
      const heavy = res.modules.find((m) => m.name === 'heavy');
      assert.strictEqual(heavy.status, 'skipped');
      assert.strictEqual(heavy.notChecked, 'out of memory');
      assert.strictEqual(heavy.crashed, 'out of memory');
      assert.notStrictEqual(heavy.status, 'passed', 'never a pass on its own');
      assert.deepStrictEqual(res.engineMeta.outOfMemory, { modules: ['heavy'], reason: 'out of memory', retried: true });
      assert.strictEqual(res.engineMeta.thread, 'process');
      assert.strictEqual(res.engineMeta.gateStatus, 'PASSED', 'the scan is not failed: the rest completed');
      // The streaming caller saw each completed module once, then the not-checked one.
      assert.deepStrictEqual(r.seen, ['alpha', 'beta', 'heavy']);
      assert.strictEqual(runner.engineChildCount(), 0);
    });
  });

  it('a module-scoped run drops the module from its list instead of skipping a suite entry', async () => {
    await withFakeChild(async (dir) => {
      const r = run(dir, 'oom-then-ok', { modules: ['alpha', 'heavy'] });
      const res = await r.p;
      const attempts = attemptsOf(r.attemptsFile);
      assert.strictEqual(attempts.length, 2);
      assert.deepStrictEqual(attempts[1].skip, [], 'no skip list: the scoped list lost the module');
      assert.deepStrictEqual(attempts[1].modules, ['alpha']);
      assert.strictEqual(res.modules.find((m) => m.name === 'heavy').notChecked, 'out of memory');
    });
  });
});

describe('B: a second out-of-memory, or no module in flight, is an honest rejection', () => {
  it('a second OOM (in another module) rejects engine:out-of-memory after exactly two attempts', async () => {
    await withFakeChild(async (dir) => {
      const r = run(dir, 'oom-twice');
      await assert.rejects(r.p, (e) => {
        assert.strictEqual(e.engineReason, 'engine:out-of-memory', 'the executor maps this to a terminal not-checked result');
        assert.strictEqual(e.firstAttemptOutOfMemoryIn, 'heavy');
        return true;
      });
      assert.strictEqual(attemptsOf(r.attemptsFile).length, 2, 'once, never a third attempt');
      assert.strictEqual(runner.engineChildCount(), 0);
    });
  });

  it('an OOM before any module started is not retried: nothing to skip', async () => {
    await withFakeChild(async (dir) => {
      const r = run(dir, 'never-started');
      await assert.rejects(r.p, (e) => e.engineReason === 'engine:out-of-memory');
      // the stand-in announces alpha and beta before dying, so they finished: nothing was in flight
      assert.strictEqual(attemptsOf(r.attemptsFile).length, 1);
    });
  });
});

describe('D: controls', () => {
  it('a child that completes is one attempt with no outOfMemory note and no extra module', async () => {
    await withFakeChild(async (dir) => {
      const r = run(dir, 'fine');
      const res = await r.p;
      assert.strictEqual(attemptsOf(r.attemptsFile).length, 1);
      assert.strictEqual(res.engineMeta.outOfMemory, undefined);
      assert.deepStrictEqual(res.modules.map((m) => m.name), ['alpha', 'beta', 'heavy']);
      assert.strictEqual(res.modules.find((m) => m.name === 'heavy').status, 'passed');
    });
  });

  it('a crash that is not out of memory, mid-module, is not retried', async () => {
    await withFakeChild(async (dir) => {
      const r = run(dir, 'crash-in-module');
      await assert.rejects(r.p, (e) => e.engineReason === 'engine:crashed');
      assert.strictEqual(attemptsOf(r.attemptsFile).length, 1);
    });
  });
});

describe('C: the partial result reads as partial, never as a pass', () => {
  it('the verdict lists the module, says why, and the run is not complete', async () => {
    await withFakeChild(async (dir) => {
      const res = await run(dir, 'oom-then-ok').p;
      const crashed = verdict.crashedModulesOf(res);
      assert.deepStrictEqual(crashed.map((c) => [c.name, c.reason]), [['heavy', 'out of memory']]);
      const cut = verdict.budgetCutOf(res);
      assert.ok(cut, 'a cut run');
      assert.strictEqual(cut.status, 'PARTIAL');
      assert.ok(verdict.partialSentence(res), 'a sentence says so');
      assert.ok(verdict.incompleteRun(res), 'a commit status would be error, not success');
    });
  });
  it('control: the same result without the out-of-memory module is not a cut run', () => {
    const clean = { modules: [{ name: 'alpha', status: 'passed', checks: 1, issues: 0 }], engineMeta: { gateStatus: 'PASSED' } };
    assert.strictEqual(verdict.budgetCutOf(clean), null);
    assert.strictEqual(verdict.incompleteRun(clean), null);
  });
});
