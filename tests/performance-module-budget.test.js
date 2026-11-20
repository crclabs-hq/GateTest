// =============================================================================
// PERFORMANCE MODULE — the runner's per-module budget (config._moduleTimeoutMs).
// =============================================================================
// The pattern of src/modules/cross-file-taint.js (PR #9331): the module stops
// reading files at 0.75 of the budget and files ONE `performance:not-checked`
// check saying how many files it did not analyse. Without a budget it runs as
// before. (tests/performance-budget.test.js is a different module,
// performanceBudget.)
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PerformanceModule = require('../src/modules/performance');

const LEAKY = [
  'export function useViewport() {',
  '  useEffect(() => {',
  "    window.addEventListener('resize', onResize);",
  "    window.addEventListener('scroll', onScroll);",
  "    document.addEventListener('keydown', onKey);",
  '  }, []);',
  '}',
].join('\n');
// The same hook with the AbortController { signal } cleanup: must stay quiet.
const SAFE = [
  'export function useViewport() {',
  '  useEffect(() => {',
  '    const c = new AbortController();',
  "    window.addEventListener('resize', onResize, { signal: c.signal });",
  "    window.addEventListener('scroll', onScroll, { signal: c.signal });",
  "    document.addEventListener('keydown', onKey, { signal: c.signal });",
  '    return () => c.abort();',
  '  }, []);',
  '}',
].join('\n');
const FILLER = Array.from({ length: 60 }, (_, i) => `export function helper${i}(a, b) { return a + b + ${i}; }`).join('\n') + '\n';

function makeResult() {
  const checks = [];
  return { checks, addCheck(name, passed, meta = {}) { checks.push({ name, passed, ...meta }); } };
}

function write(root, rel, body) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
}

function treeOf(root, count) {
  write(root, 'src/a-leaky.ts', LEAKY);
  for (let i = 0; i < count; i++) write(root, `src/f${String(i).padStart(5, '0')}.ts`, FILLER);
}

const cfgOf = (root, extra = {}) => ({ projectRoot: root, config: { thresholds: {} }, getModuleConfig: () => ({}), ...extra });
const notChecked = (result) => result.checks.filter((c) => c.name === 'performance:not-checked');
const leaks = (result) => result.checks.filter((c) => !c.passed && c.name.startsWith('perf:event-cleanup:')).map((c) => c.name);

// Date.now advances `stepMs` per call, so a budget is spent after a countable
// number of files, whatever the machine's speed.
async function withFakeClock(stepMs, fn) {
  const real = Date.now;
  const base = real();
  let n = 0;
  Date.now = () => base + (n++) * stepMs;
  try { return await fn(); } finally { Date.now = real; }
}

describe('performance module — the runner module budget', () => {
  it('CONTROL (a): a spent budget gives one not-checked check, keeps the finding it reached, and stops reading', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-perfmod-'));
    try {
      treeOf(root, 300);
      const result = makeResult();
      await withFakeClock(100, () => new PerformanceModule().run(result, cfgOf(root, { _moduleTimeoutMs: 10_000 })));
      const nc = notChecked(result);
      assert.strictEqual(nc.length, 1, 'exactly one performance:not-checked check');
      assert.strictEqual(nc[0].notChecked, true);
      assert.strictEqual(nc[0].passed, true, 'a budget cut never blocks the gate');
      assert.strictEqual(nc[0].severity, 'info');
      assert.ok(nc[0].notAnalysed > 100, `most files not analysed, got ${nc[0].notAnalysed}`);
      assert.match(nc[0].message, /\d+ file\(s\) not analysed/);
      assert.deepStrictEqual(leaks(result), ['perf:event-cleanup:src/a-leaky.ts'], 'the finding reached before the cut is kept');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('CONTROL (a): a 1 ms budget on a large tree returns promptly and says not checked', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-perfmod-big-'));
    try {
      treeOf(root, 1500);
      const full = makeResult();
      let t = Date.now();
      await new PerformanceModule().run(full, cfgOf(root));
      const fullMs = Date.now() - t;
      const cut = makeResult();
      t = Date.now();
      await new PerformanceModule().run(cut, cfgOf(root, { _moduleTimeoutMs: 1 }));
      const cutMs = Date.now() - t;
      assert.strictEqual(notChecked(cut).length, 1);
      assert.strictEqual(notChecked(full).length, 0, 'no budget, no not-checked check');
      assert.ok(cutMs < fullMs * 0.6, `cut run ${cutMs} ms must be well under the full run ${fullMs} ms`);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('CONTROL (b): with no budget a true positive still fires and the safe idiom stays quiet', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-perfmod-nobudget-'));
    try {
      write(root, 'src/hooks/useViewport.ts', LEAKY);
      write(root, 'src/hooks/useSafeViewport.ts', SAFE);
      const result = makeResult();
      await new PerformanceModule().run(result, cfgOf(root));
      assert.deepStrictEqual(leaks(result), ['perf:event-cleanup:src/hooks/useViewport.ts']);
      assert.strictEqual(notChecked(result).length, 0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
