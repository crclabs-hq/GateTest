'use strict';

/** Control-pair tests for GT-1.3 (test sharding) and GT-1.4 (unified self-scan). */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { parseShardSpec, selectShard } = require('../scripts/lib/test-shards');
const { projectModuleResultAtThreshold, evaluateUnifiedReport, formatSummary } = require('../scripts/ci/unified-self-scan');
const { DEFAULT_CONFIG } = require('../src/core/config');
const { BLOCK_THRESHOLD } = require('../src/core/confidence');
const { VERDICT } = require('../src/core/unified-suite-derivation');

const ROOT = path.resolve(__dirname, '..');
const RUN_TESTS = path.join(ROOT, 'scripts', 'run-tests.js');

describe('[GT-1.3] deterministic test sharding (scripts/lib/test-shards.js + run-tests.js)', () => {
  it('partitions real tests/*.test.js across 2 shards with zero dropped or duplicated files', () => {
    const allFiles = fs.readdirSync(path.join(ROOT, 'tests')).filter((f) => f.endsWith('.test.js')).map((f) => `tests/${f}`).sort();
    assert.ok(allFiles.length > 500);
    const s1 = selectShard(allFiles, '1/2');
    const s2 = selectShard(allFiles, '2/2');
    const combined = [...s1, ...s2].sort();
    assert.deepEqual(combined, allFiles);
    assert.equal(new Set(combined).size, allFiles.length);
    assert.ok(Math.abs(s1.length - s2.length) <= 1);
    assert.deepEqual(selectShard([...allFiles].reverse(), '1/2'), s1);
    assert.deepEqual(selectShard([...allFiles].reverse(), '2/2'), s2);
  });

  it('rejects invalid shard specs and empty shards (fail-closed)', () => {
    for (const bad of ['', '0/2', '3/2', '1/0', 'abc', '1', '1/2/3', null, undefined]) {
      assert.throws(() => parseShardSpec(bad), /--shard/);
    }
    assert.throws(() => selectShard([], '1/2'), /empty file list/);
    assert.throws(() => selectShard(['a.test.js', 'b.test.js'], '3/3'), /selected 0/);
  });

  describe('end-to-end through scripts/run-tests.js --shard', () => {
    let dir;
    before(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-shard-e2e-'));
      const passBody = "const { test } = require('node:test'); test('ok', () => {});\n";
      const failBody = "const { test } = require('node:test'); const assert = require('node:assert'); test('boom', () => assert.equal(1, 2));\n";
      for (const [name, body] of [['a.test.js', passBody], ['b.test.js', failBody], ['c.test.js', passBody], ['d.test.js', passBody]]) {
        fs.writeFileSync(path.join(dir, name), body);
      }
    });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const runShard = (spec) => {
      const r = spawnSync(process.execPath, [RUN_TESTS, '--timeout', '5000', '--shard', spec, '*.test.js'], { cwd: dir, encoding: 'utf8', timeout: 30000 });
      return { code: r.status, out: r.stdout + r.stderr };
    };

    it('runs disjoint halves: shard 1/2 passes; shard 2/2 catches failure in b; invalid shard exits 2', () => {
      const r1 = runShard('1/2');
      assert.equal(r1.code, 0, r1.out);
      assert.match(r1.out, /^# files 2$/m);
      assert.match(r1.out, /SUITE: PASSED/);

      const r2 = runShard('2/2');
      assert.equal(r2.code, 1, r2.out);
      assert.match(r2.out, /^# files 2$/m);
      assert.match(r2.out, /b\.test\.js/);
      assert.match(r2.out, /SUITE: FAILED/);

      const bad = runShard('3/2');
      assert.equal(bad.code, 2, bad.out);
      assert.match(bad.out, /--shard/);
    });
  });
});

function buildFullReport(overrides = {}, extra = {}) {
  const suites = extra.suites || DEFAULT_CONFIG.suites;
  const results = suites.full.map((mod) => ({
    module: mod, status: 'passed', errors: 0, blockingErrors: 0, softErrors: 0, warnings: 0,
    checks: [{ name: `${mod}:ok`, passed: true, severity: 'info' }], error: null, ...(overrides[mod] || {}),
  }));
  return {
    gatetest: { gateStatus: extra.fullGateStatus || VERDICT.PASSED },
    summary: { modelVerdictsBlock: extra.modelVerdictsBlock === true, notCheckedModules: extra.notCheckedModules || [] },
    failures: extra.failures || [],
    results,
  };
}

describe('[GT-1.4] unified-self-scan: single full scan enforces BOTH full (0.95) and derived quick (0.70)', () => {
  it('CONTROL 1 (anti-weakening): quick error with 0.70 <= confidence < 0.95 blocks derived quick even when full@0.95 passed', () => {
    const report = buildFullReport({
      secrets: {
        status: 'passed', errors: 1, blockingErrors: 0, softErrors: 1,
        checks: [{ name: 'secrets:token', passed: false, severity: 'error', confidence: 0.80, file: 'src/a.js', line: 12 }],
      },
    });
    const ev = evaluateUnifiedReport(report, { fullExitCode: 0 });
    assert.equal(ev.quickThreshold, BLOCK_THRESHOLD);
    assert.equal(ev.quickVerdict.status, VERDICT.BLOCKED);
    assert.deepEqual(ev.quickVerdict.blockingModules, ['secrets']);
    assert.equal(ev.exitCode, 1);
    assert.match(formatSummary(ev), /\[secrets\] secrets:token \(src\/a\.js:12\)/);
  });

  it('CONTROL 2: soft errors (< 0.70), suppressed, and overridden checks do not falsely block derived quick', () => {
    const report = buildFullReport({
      syntax: {
        status: 'passed', errors: 2, blockingErrors: 0, softErrors: 2,
        checks: [
          { name: 'syntax:doc', passed: false, severity: 'error', confidence: 0.30 },
          { name: 'syntax:test', passed: false, severity: 'error', confidence: 0.60 },
        ],
      },
      hardcodedUrl: {
        status: 'passed', errors: 2, blockingErrors: 0, softErrors: 2,
        checks: [
          { name: 'url:sup', passed: false, severity: 'error', confidence: 1.0, suppressed: true },
          { name: 'url:ovr', passed: false, severity: 'error', confidence: 1.0, overriddenBy: { id: 'risk-1' } },
        ],
      },
    });
    const ev = evaluateUnifiedReport(report, { fullExitCode: 0 });
    assert.equal(ev.quickVerdict.status, VERDICT.PASSED);
    assert.equal(ev.exitCode, 0);
  });

  it('CONTROL 3: full-only blocking error leaves derived quick PASSED while overall exit stays non-zero', () => {
    const report = buildFullReport({
      security: { status: 'failed', errors: 1, blockingErrors: 1, checks: [{ name: 'sec:sqli', passed: false, severity: 'error', confidence: 0.99 }] },
    }, { fullGateStatus: VERDICT.BLOCKED });
    const ev = evaluateUnifiedReport(report, { fullExitCode: 1 });
    assert.equal(ev.quickVerdict.status, VERDICT.PASSED);
    assert.equal(ev.exitCode, 1);
  });

  it('CONTROL 4 (honesty): missing/not_checked/partial quick module yields NOT CHECKED (exit 3); not_applicable and full-only secrets:history pass', () => {
    const missing = buildFullReport();
    missing.results = missing.results.filter((r) => r.module !== 'lint');
    assert.equal(evaluateUnifiedReport(missing, { fullExitCode: 0 }).exitCode, 3);

    const skippedNc = buildFullReport({ terraform: { status: 'skipped', skipKind: 'not_checked', checks: [{ name: 'tf:nc', passed: true, notChecked: true }] } });
    assert.equal(evaluateUnifiedReport(skippedNc, { fullExitCode: 0 }).exitCode, 3);

    const skippedNa = buildFullReport({ terraform: { status: 'skipped', skipKind: 'not_applicable', checks: [{ name: 'tf:na', passed: true, notApplicable: true }] } });
    assert.equal(evaluateUnifiedReport(skippedNa, { fullExitCode: 0 }).exitCode, 0);

    const historyPartial = buildFullReport({
      secrets: { status: 'passed', checks: [{ name: 'secrets:tree', passed: true, severity: 'info', evidence: true }, { name: 'secrets:history', passed: true, severity: 'info', notChecked: true, partial: true }] },
    });
    assert.equal(evaluateUnifiedReport(historyPartial, { fullExitCode: 0 }).quickVerdict.status, VERDICT.PASSED);

    const realPartial = buildFullReport({ secrets: { status: 'passed', checks: [{ name: 'secrets:tree', passed: true, severity: 'info', notChecked: true, partial: true }] } });
    assert.equal(evaluateUnifiedReport(realPartial, { fullExitCode: 0 }).exitCode, 3);
  });

  it('CONTROL 5: crashed module, missing report fail closed; model-judged finding respects modelVerdictsBlock', () => {
    const crashed = buildFullReport({ webHeaders: { status: 'failed', checks: [], error: 'Module "webHeaders" could not load: undici' } }, { failures: [{ module: 'webHeaders', crashed: true }] });
    assert.equal(evaluateUnifiedReport(crashed, { fullExitCode: 0 }).exitCode, 1);
    assert.equal(evaluateUnifiedReport(null, { fullExitCode: 0 }).exitCode, 3);
    const proj = projectModuleResultAtThreshold({
      module: 'lint', status: 'passed', checks: [{ name: 'lint:model', passed: false, severity: 'error', confidence: 0.9, verdictSource: 'model' }],
    }, { threshold: 0.7, modelVerdictsBlock: false });
    assert.equal(proj.errors, 0);
  });
});
