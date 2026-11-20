// =============================================================================
// SECURITY MODULE — the runner's per-module budget (config._moduleTimeoutMs).
// =============================================================================
// The pattern of src/modules/cross-file-taint.js (PR #9331): the module stops
// reading files at 0.75 of the budget and files ONE `security:not-checked`
// check saying how much it did not analyse. Without a budget it runs exactly
// as before. (tests/security-budget.test.js pins the older, separate
// fileScanTimeBudgetMs knob between checks.)
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const SecurityModule = require('../src/modules/security');

const BAD = "const express = require('express');\nconst app = express();\napp.get('/x', (req, res) => { eval(req.query.code); });\n";
const SAFE = "const n = eval('1 + 1');\nmodule.exports = n;\n";
const FILLER = Array.from({ length: 60 }, (_, i) => `function helper${i}(a, b) { return a + b + ${i}; }`).join('\n') + '\n';

function makeResult() {
  const checks = [];
  return {
    checks,
    addCheck(rule, passed, meta = {}) {
      checks.push({ rule, passed, severity: meta.severity || (passed ? 'info' : 'error'), ...meta });
    },
  };
}

function treeOf(tmp, count) {
  fs.writeFileSync(path.join(tmp, 'a-bad.js'), BAD);
  for (let i = 0; i < count; i++) fs.writeFileSync(path.join(tmp, `f${String(i).padStart(5, '0')}.js`), FILLER);
}

const cfgOf = (tmp, extra = {}) => ({ projectRoot: tmp, getModuleConfig: () => ({}), ...extra });
const notChecked = (result) => result.checks.filter((c) => c.rule === 'security:not-checked');

// Date.now advances `stepMs` per call, so a budget is spent after a countable
// number of files, whatever the machine's speed.
async function withFakeClock(stepMs, fn) {
  const real = Date.now;
  const base = real();
  let n = 0;
  Date.now = () => base + (n++) * stepMs;
  try { return await fn(); } finally { Date.now = real; }
}

describe('security module — the runner module budget', () => {
  it('CONTROL (a): a spent budget gives one not-checked check, keeps the finding it reached, and stops reading', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-secmod-'));
    try {
      treeOf(tmp, 300);
      const result = makeResult();
      await withFakeClock(100, () => new SecurityModule().run(result, cfgOf(tmp, { _moduleTimeoutMs: 10_000 })));
      const nc = notChecked(result);
      assert.strictEqual(nc.length, 1, 'exactly one security:not-checked check');
      assert.strictEqual(nc[0].notChecked, true);
      assert.strictEqual(nc[0].passed, true, 'a budget cut never blocks the gate');
      assert.strictEqual(nc[0].severity, 'info');
      assert.ok(nc[0].notAnalysed > 100, `most files not analysed, got ${nc[0].notAnalysed}`);
      assert.match(nc[0].message, /\d+ file\(s\) not analysed/);
      assert.ok(result.checks.some((c) => c.rule.startsWith('security:eval()') && !c.passed), 'the finding reached before the cut is kept');
      assert.ok(!result.checks.some((c) => c.rule === 'security:secrets-scan'), 'no clean "none found" for a scan that was cut');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('CONTROL (a): a 1 ms budget on a large tree returns promptly and says not checked', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-secmod-big-'));
    try {
      treeOf(tmp, 1500);
      const full = makeResult();
      let t = Date.now();
      await new SecurityModule().run(full, cfgOf(tmp));
      const fullMs = Date.now() - t;
      const cut = makeResult();
      t = Date.now();
      await new SecurityModule().run(cut, cfgOf(tmp, { _moduleTimeoutMs: 1 }));
      const cutMs = Date.now() - t;
      assert.strictEqual(notChecked(cut).length, 1);
      assert.strictEqual(notChecked(full).length, 0, 'no budget, no not-checked check');
      assert.ok(cutMs < fullMs * 0.6, `cut run ${cutMs} ms must be well under the full run ${fullMs} ms`);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('CONTROL (b): with no budget a true positive still fires and the safe idiom stays quiet', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-secmod-nobudget-'));
    try {
      fs.writeFileSync(path.join(tmp, 'bad.js'), BAD);
      fs.writeFileSync(path.join(tmp, 'good.js'), SAFE);
      const result = makeResult();
      await new SecurityModule().run(result, cfgOf(tmp));
      const evals = result.checks.filter((c) => c.rule.startsWith('security:eval()') && !c.passed);
      assert.deepStrictEqual(evals.map((c) => c.file), ['bad.js']);
      assert.strictEqual(notChecked(result).length, 0);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});
