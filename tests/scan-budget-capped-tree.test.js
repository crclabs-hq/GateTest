'use strict';
/**
 * Tallrig PR 9741 (50 changed files, a tree over the scan cap) ran a whole-tree scan twice and ran out of
 * budget twice (65 then 67 of 81 modules). Three causes, one test each pair:
 *
 *   1. A capped tree is diff-scoped when the host's own path list for the change is complete (every listed
 *      path in the head tree was read). A listed path that was not read is NOT silently narrowed past.
 *   2. The archive/workspace load has its own allowance; the engine's budget starts when the engine starts
 *      and the total stays at budget + allowance, inside what the worker can hold.
 *   3. engineMeta records loadMs, engineBudgetMs, diffScopePlan and per-module durations.
 */
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { hostedEngineBudget } = require('../website/app/lib/hosted-budget.js');
const { HOSTED_SCAN_BUDGET_MS, HOSTED_LOAD_ALLOWANCE_MS, STUCK_RUNNING_MINUTES } = require('../website/app/lib/scan-queue-store.js');
const { DEFAULT_LIMITS } = require('../website/app/lib/scan-worker-process.js');

const BASE_SHA = 'a'.repeat(40);
const LOG = 'function d() { console.log("x"); }\nmodule.exports = d;\n';
const execer = (extra = '') => `import { execSync } from 'child_process';\nexport function runA(cmd) {\n  return execSync(cmd);\n}\n${extra}`;
const UNREAD = 'src/unread/never-read.js';

function tree(ref) {
  const head = ref !== BASE_SHA;
  const fileContents = [
    { path: 'package.json', content: '{"name":"d","version":"1.0.0"}\n' },
    { path: 'src/execa.js', content: execer(head ? LOG : '') },
    { path: 'src/unrelated.js', content: LOG },
    ...Array.from({ length: 9 }, (_, i) => ({ path: `src/filler/f${i}.js`, content: `export const f${i} = ${i};\n` })),
  ];
  // The head read was cut by the cap: UNREAD is listed in the tree and never read; no digests (the read could not give them).
  return head
    ? { paths: [...fileContents.map((f) => f.path), UNREAD], fileContents, truncated: true }
    : { paths: fileContents.map((f) => f.path), fileContents, truncated: false };
}

const state = { clockJumpMs: 0, loadOpts: [] };
let runScan;
before(() => {
  ({ runScan } = loadTsTree('app/lib/scan-executor.ts', {
    './db': { getDb: () => { throw new Error('no database in this test'); } },
    './gluecron-client': { // retired-ok: compatibility module path
      loadRepoFiles: async (_o, _r, ref, _t, opts) => {
        state.loadOpts.push({ ref, deadlineMs: opts && opts.deadlineMs });
        if (ref !== BASE_SHA && state.clockJumpMs) { const real = Date.now; Date.now = () => real() + state.clockJumpMs; }
        return tree(ref);
      },
      loadGitlabRepoFiles: async () => { throw new Error('not used'); },
      resolveRepoAuth: async () => ({ token: 'test-token', source: 'test' }),
      isRepoNotFound: () => false,
    },
  }));
});

async function scan(extra, clockJumpMs = 0) {
  state.clockJumpMs = clockJumpMs; state.loadOpts = [];
  const real = Date.now;
  try {
    return await runScan('https://github.com/acme/d', 'deterministic', { baseRef: BASE_SHA, diffScope: { eligible: true }, ...extra });
  } finally { Date.now = real; }
}
const files = (res) => new Set((res.findings || []).map((f) => f.file).filter(Boolean));

describe('capped tree, host path list (1)', () => {
  it('control: every listed changed path was read, so the capped tree stays diff-scoped and a finding in the change is reported', async () => {
    const res = await scan({ changedPaths: ['src/execa.js'] });
    assert.equal(res.changedAllRead, true);
    assert.equal(res.engineMeta.diffScope.scope, 'diff');
    assert.equal(res.engineMeta.diffScope.treeCapped, true);
    assert.equal(res.engineMeta.diffScopePlan.scope, 'diff');
    assert.equal(res.engineMeta.diffScopeFallback, undefined);
    assert.ok(files(res).has('src/execa.js'), 'the finding in the changed file is reported');
    assert.ok(!files(res).has('src/unrelated.js'), 'an untouched file is outside the scope');
  });

  it('a listed changed path that was not read is not silently narrowed: it falls back, named', async () => {
    const res = await scan({ changedPaths: ['src/execa.js', UNREAD] });
    assert.equal(res.changedAllRead, false);
    assert.deepEqual(res.changedUnread.paths, [UNREAD]);
    assert.equal(res.engineMeta.diffScope, undefined, 'a full scan, not a narrowed one');
    assert.match(res.engineMeta.diffScopeFallback, /file cap/);
    assert.equal(res.engineMeta.diffScopePlan.scope, 'full');
  });

  it('control: with no host list the capped tree stays unknown and falls back, as before', async () => {
    const res = await scan({});
    assert.equal(res.changedAllRead, null);
    assert.equal(res.engineMeta.diffScope, undefined);
    assert.match(res.engineMeta.diffScopeFallback, /file cap/);
  });
});

describe('the load has its own allowance (2)', () => {
  it('the readers stop at the load allowance, not at the engine budget', async () => {
    const t0 = Date.now();
    await scan({ changedPaths: ['src/execa.js'] });
    const dl = state.loadOpts[0].deadlineMs;
    assert.ok(dl >= t0 + HOSTED_LOAD_ALLOWANCE_MS && dl <= Date.now() + HOSTED_LOAD_ALLOWANCE_MS);
  });

  it('a 40 s load leaves the engine its full budget; the clock started when the engine did', async () => {
    const res = await scan({ changedPaths: ['src/execa.js'] }, 40_000);
    assert.ok(res.engineMeta.loadMs >= 40_000, `loadMs ${res.engineMeta.loadMs}`);
    assert.equal(res.engineMeta.engineBudgetMs, HOSTED_SCAN_BUDGET_MS);
  });

  it('a load that overruns its allowance takes the overrun from the engine, never from the ceiling', () => {
    const startTime = 1_000_000;
    const ceiling = startTime + HOSTED_SCAN_BUDGET_MS + HOSTED_LOAD_ALLOWANCE_MS;
    for (const loadMs of [0, 40_000, HOSTED_LOAD_ALLOWANCE_MS, 150_000, 400_000]) {
      const b = hostedEngineBudget({ startTime, now: startTime + loadMs, engineBudgetMs: HOSTED_SCAN_BUDGET_MS, loadAllowanceMs: HOSTED_LOAD_ALLOWANCE_MS });
      assert.ok(b.engineDeadlineMs <= ceiling, `load ${loadMs}: deadline within the ceiling`);
      if (loadMs <= HOSTED_LOAD_ALLOWANCE_MS) assert.equal(b.engineBudgetMs, HOSTED_SCAN_BUDGET_MS, `load ${loadMs}: engine budget untouched`);
      else assert.equal(b.engineBudgetMs, Math.max(0, HOSTED_SCAN_BUDGET_MS + HOSTED_LOAD_ALLOWANCE_MS - loadMs));
    }
  });

  it('the total stays inside what the worker can hold', () => {
    const total = HOSTED_SCAN_BUDGET_MS + HOSTED_LOAD_ALLOWANCE_MS;
    assert.ok(DEFAULT_LIMITS.wallClockMs >= total + 90_000, 'the child process wall clock covers load + engine + one module');
    assert.ok(DEFAULT_LIMITS.wallClockMs + 150_000 < STUCK_RUNNING_MINUTES * 60_000, 'inside the stuck threshold, grace included');
  });
});

describe('engineMeta records what the next diagnosis needs (3)', () => {
  it('loadMs, engineBudgetMs, diffScopePlan and per-module durations are present', async () => {
    const res = await scan({ changedPaths: ['src/execa.js'] });
    const m = res.engineMeta;
    assert.equal(typeof m.loadMs, 'number');
    assert.equal(typeof m.engineBudgetMs, 'number');
    assert.ok(m.diffScopePlan && m.diffScopePlan.scope);
    assert.ok(Object.keys(m.moduleDurationsMs).length > 0);
    for (const v of Object.values(m.moduleDurationsMs)) assert.equal(typeof v, 'number');
  });
});
