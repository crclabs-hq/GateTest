'use strict';
/**
 * GT-F.127: Gate new code by default via stable ruleIdentity baseline.
 *
 * Proves:
 *  1. 200 pre-existing findings + 1 new error -> gate BLOCKS on the 1 new
 *     error while the 200 pre-existing findings are reported as carried.
 *  2. Shifting a finding down by 25 lines (or adding a column) stays carried
 *     via ruleIdentity; adding a second instance in the same file blocks.
 *  3. Legacy v1 baseline files still load and carry; untrusted scans refuse
 *     the committed baseline.
 *  4. Clean repo control -> PASSED with carried: 0.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir } = require('./helpers/tmp-dir');
const baseline = require('../src/core/baseline');
const { GateTestRunner } = require('../src/core/runner');
const { plainSummaryLines } = require('../src/core/plain-summary');

const T0 = 1_700_000_000_000;

function makeConfig(root, modules = ['security', 'codeQuality']) {
  return {
    projectRoot: root,
    config: {},
    get: () => undefined,
    getModuleConfig: () => ({}),
    getThreshold: () => undefined,
    getSuite: () => modules,
  };
}

async function runWithModules(root, modEmitters, opts = {}) {
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'index.js'), "'use strict';\nmodule.exports = {};\n");
  const names = Object.keys(modEmitters);
  const runner = new GateTestRunner(makeConfig(root, names), { silent: true, ...opts });
  for (const name of names) {
    runner.register(name, { name, description: name, run: async (result) => modEmitters[name](result) });
  }
  await runner.run(names);
  return { runner, summary: runner._buildSummary(T0, T0 + 10) };
}

describe('GT-F.127 — gate new code by default via ruleIdentity baseline', () => {
  it('200 pre-existing findings + 1 new error: blocks on the 1 new error and reports 200 carried', async () => {
    const root = makeTempDir('gt-f127-200-');
    const emitLegacy = (mod, start, count) => (result) => {
      for (let i = start; i < start + count; i += 1) {
        const file = `src/legacy/file-${i}.js`;
        result.addCheck(`${mod}:legacy-rule:${file}:${10 + (i % 50)}`, false, {
          severity: 'error', file, line: 10 + (i % 50), confidence: 1,
        });
      }
    };

    const cap = await runWithModules(root, {
      security: emitLegacy('sec', 0, 100),
      codeQuality: emitLegacy('cq', 100, 100),
    }, { captureBaseline: true });
    assert.equal(cap.summary.baseline.captured, 200);
    const saved = JSON.parse(fs.readFileSync(baseline.baselinePath(root), 'utf8'));
    assert.equal(saved.version, 2);
    assert.equal(saved.identity, 'rule-identity');

    const { runner, summary } = await runWithModules(root, {
      security: (result) => {
        emitLegacy('sec', 0, 100)(result);
        result.addCheck('sec:new-eval:src/new-feature.js:5', false, {
          severity: 'error', file: 'src/new-feature.js', line: 5, confidence: 1,
        });
      },
      codeQuality: emitLegacy('cq', 100, 100),
    });

    assert.equal(summary.gateStatus, 'BLOCKED');
    assert.equal(summary.checks.blockingErrors, 1);
    assert.equal(summary.checks.baselined, 200);
    assert.equal(summary.checks.carried, 200);
    assert.equal(summary.carried.total, 200);
    assert.deepEqual(summary.carried.byModule, { security: 100, codeQuality: 100 });
    assert.equal(summary.baseline.carried, 200);
    assert.equal(summary.baseline.identity, 'rule-identity');

    const allChecks = runner.results.flatMap((r) => r.checks);
    assert.equal(allChecks.filter((c) => c.carried === true && c.suppressReason === 'baseline').length, 200);
    const newFinding = allChecks.find((c) => c.name === 'sec:new-eval:src/new-feature.js:5');
    assert.ok(newFinding && !newFinding.suppressed && !newFinding.carried);

    const recap = plainSummaryLines(summary, { hasBaseline: true, diffScoped: false, cli: 'gatetest' }, { color: false }).join('\n');
    assert.match(recap, /Carried: 200 pre-existing finding\(s\) baselined — not blocking/);
    assert.match(recap, /1 issue is blocking/);
  });

  it('stability control: +25 line shift stays carried via ruleIdentity; a second instance in same file blocks', async () => {
    const root = makeTempDir('gt-f127-shift-');
    const a = baseline.stableFingerprint('hardcodedUrl', { name: 'hardcoded-url:localhost:src/cfg.js:12', file: 'src/cfg.js' }, 'src/cfg.js', root);
    const b = baseline.stableFingerprint('hardcodedUrl', { name: 'hardcoded-url:localhost:src/cfg.js:37:9', file: path.join(root, 'src/cfg.js') }, path.join(root, 'src/cfg.js'), root);
    assert.equal(a, b);

    await runWithModules(root, {
      security: (r) => r.addCheck('sec:eval:src/app.js:12', false, { severity: 'error', file: 'src/app.js', line: 12, confidence: 1 }),
    }, { captureBaseline: true });

    const shifted = await runWithModules(root, {
      security: (r) => r.addCheck('sec:eval:src/app.js:37', false, { severity: 'error', file: 'src/app.js', line: 37, confidence: 1 }),
    });
    assert.equal(shifted.summary.gateStatus, 'PASSED');
    assert.equal(shifted.summary.checks.blockingErrors, 0);
    assert.equal(shifted.summary.carried.total, 1);

    const doubled = await runWithModules(root, {
      security: (r) => {
        r.addCheck('sec:eval:src/app.js:37', false, { severity: 'error', file: 'src/app.js', line: 37, confidence: 1 });
        r.addCheck('sec:eval:src/app.js:88', false, { severity: 'error', file: 'src/app.js', line: 88, confidence: 1 });
      },
    });
    assert.equal(doubled.summary.gateStatus, 'BLOCKED');
    assert.equal(doubled.summary.checks.blockingErrors, 1);
    assert.equal(doubled.summary.carried.total, 1);

    const standalone = [{ module: 'security', checks: [
      { name: 'sec:eval:src/app.js:60', passed: false, severity: 'error', file: 'src/app.js' },
      { name: 'sec:eval:src/app.js:90', passed: false, severity: 'error', file: 'src/app.js' },
    ] }];
    const applied = baseline.applyBaselineToResults(standalone, baseline.load(root), root);
    assert.equal(applied.total, 1);
    assert.equal(applied.blocking, 1);
    assert.equal(standalone[0].checks[0].carried, true);
    assert.ok(!standalone[0].checks[1].carried);
  });

  it('legacy v1 baseline still carries; untrusted scan refuses committed baseline', async () => {
    const root = makeTempDir('gt-f127-v1-');
    const dir = path.join(root, '.gatetest');
    fs.mkdirSync(dir, { recursive: true });
    const legacyKey = baseline.fingerprint('security', 'sec:old-rule:src/old.js:10', 'src/old.js', root);
    fs.writeFileSync(path.join(dir, 'baseline.json'), JSON.stringify({
      version: 1, capturedAt: '2026-01-01T00:00:00.000Z', count: 1,
      fingerprints: { [legacyKey]: { severity: 'error', count: 1 } },
    }));

    const emit = { security: (r) => r.addCheck('sec:old-rule:src/old.js:42', false, { severity: 'error', file: 'src/old.js', line: 42, confidence: 1 }) };
    const trusted = await runWithModules(root, emit);
    assert.equal(trusted.summary.gateStatus, 'PASSED');
    assert.equal(trusted.summary.carried.total, 1);
    assert.equal(trusted.summary.baseline.identity, 'legacy-fingerprint');

    const untrusted = await runWithModules(root, emit, { trust: 'untrusted' });
    assert.equal(untrusted.summary.gateStatus, 'BLOCKED');
    assert.equal(untrusted.summary.checks.blockingErrors, 1);
    assert.equal(untrusted.summary.carried.total, 0);
  });

  it('clean repo control: 0 pre-existing, 0 new -> PASSED with carried: 0', async () => {
    const root = makeTempDir('gt-f127-clean-');
    const { summary } = await runWithModules(root, {
      security: (r) => r.addCheck('sec:clean', true, { severity: 'error', file: 'src/ok.js' }),
    });
    assert.equal(summary.gateStatus, 'PASSED');
    assert.equal(summary.checks.blockingErrors, 0);
    assert.equal(summary.checks.carried, 0);
    assert.equal(summary.carried.total, 0);
  });
});
