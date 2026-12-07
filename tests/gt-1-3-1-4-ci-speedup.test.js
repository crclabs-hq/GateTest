'use strict';

/** Control-pair tests for GT-1.3 (test sharding) and GT-1.4 (unified self-scan). */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { parseShardSpec, selectShard } = require('../scripts/lib/test-shards');
const { buildChildEnv, collectCrashedModules, projectModuleResultAtThreshold, evaluateUnifiedReport, formatSummary, validateExtraArgs } = require('../scripts/ci/unified-self-scan');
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
    for (const bad of ['', '0/2', '3/2', '1/0', 'abc', '1', '1/2/3', null, undefined]) assert.throws(() => parseShardSpec(bad), /--shard/);
    assert.throws(() => selectShard([], '1/2'), /empty file list/);
    assert.throws(() => selectShard(['a.test.js', 'b.test.js'], '3/3'), /selected 0/);
  });

  describe('end-to-end through scripts/run-tests.js --shard', () => {
    let dir;
    before(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-shard-e2e-'));
      const ok = "const { test } = require('node:test'); test('ok', () => {});\n";
      const fail = "const { test } = require('node:test'); const assert = require('node:assert'); test('boom', () => assert.equal(1, 2));\n";
      for (const [n, b] of [['a.test.js', ok], ['b.test.js', fail], ['c.test.js', ok], ['d.test.js', ok]]) fs.writeFileSync(path.join(dir, n), b);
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
    summary: { modelVerdictsBlock: extra.modelVerdictsBlock === true, notChecked: extra.notChecked || [], skippedNotChecked: extra.skippedNotChecked || [] },
    failures: extra.failures || [],
    results,
  };
}

describe('[GT-1.4] unified-self-scan: single full scan enforces BOTH full (0.95) and derived quick (0.70)', () => {
  it('CONTROL 1 (anti-weakening): quick error with 0.70 <= confidence < 0.95 blocks derived quick even when full@0.95 passed', () => {
    const report = buildFullReport({
      secrets: { status: 'passed', errors: 1, blockingErrors: 0, softErrors: 1, checks: [{ name: 'secrets:token', passed: false, severity: 'error', confidence: 0.80, file: 'src/a.js', line: 12 }] },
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
      syntax: { status: 'passed', errors: 2, checks: [{ name: 'syntax:doc', passed: false, severity: 'error', confidence: 0.30 }, { name: 'syntax:test', passed: false, severity: 'error', confidence: 0.60 }] },
      hardcodedUrl: { status: 'passed', errors: 2, checks: [{ name: 'url:sup', passed: false, severity: 'error', confidence: 1.0, suppressed: true }, { name: 'url:ovr', passed: false, severity: 'error', confidence: 1.0, overriddenBy: { id: 'risk-1' } }] },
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
    assert.equal(evaluateUnifiedReport(buildFullReport({ terraform: { status: 'skipped', skipKind: 'not_checked', checks: [{ name: 'tf:nc', passed: true, notChecked: true }] } }), { fullExitCode: 0 }).exitCode, 3);
    assert.equal(evaluateUnifiedReport(buildFullReport({ terraform: { status: 'skipped', skipKind: 'not_applicable', checks: [{ name: 'tf:na', passed: true, notApplicable: true }] } }), { fullExitCode: 0 }).exitCode, 0);
    const historyPartial = buildFullReport({ secrets: { status: 'passed', checks: [{ name: 'secrets:tree', passed: true, severity: 'info', evidence: true }, { name: 'secrets:history', passed: true, severity: 'info', notChecked: true, partial: true }] } });
    assert.equal(evaluateUnifiedReport(historyPartial, { fullExitCode: 0 }).quickVerdict.status, VERDICT.PASSED);
    const realPartial = buildFullReport({ secrets: { status: 'passed', checks: [{ name: 'secrets:tree', passed: true, severity: 'info', notChecked: true, partial: true }] } });
    assert.equal(evaluateUnifiedReport(realPartial, { fullExitCode: 0 }).exitCode, 3);
  });

  it('CONTROL 5: crashed/notChecked modules, missing report, --suite overrides fail closed; deferred security:secret:* at [0.70, 0.95) blocks quick', () => {
    const crashed = buildFullReport({ webHeaders: { status: 'failed', checks: [], error: 'Module "webHeaders" could not load: undici' } }, { failures: [{ module: 'webHeaders', crashed: true }] });
    assert.equal(evaluateUnifiedReport(crashed, { fullExitCode: 0 }).exitCode, 1);
    assert.deepEqual([...collectCrashedModules({ summary: { notChecked: [{ module: 'lint', kind: 'crashed' }], skippedNotChecked: [{ module: 'syntax', loadFailed: true }] } })].sort(), ['lint', 'syntax']);
    assert.equal(evaluateUnifiedReport(null, { fullExitCode: 0 }).exitCode, 3);
    assert.equal(projectModuleResultAtThreshold({ module: 'lint', status: 'passed', checks: [{ name: 'lint:model', passed: false, severity: 'error', confidence: 0.9, verdictSource: 'model' }] }, { threshold: 0.7, modelVerdictsBlock: false }).errors, 0);

    // Deferred security:secret:* at 0.80 (non-blocking under full@0.95) MUST block derived quick@0.70.
    const evDeferred = evaluateUnifiedReport(buildFullReport({
      security: { status: 'passed', errors: 1, checks: [{ name: 'security:secret:src/app.js:42', passed: false, severity: 'error', confidence: 0.80, file: 'src/app.js', line: 42 }] },
    }), { fullExitCode: 0 });
    assert.equal(evDeferred.quickVerdict.status, VERDICT.BLOCKED);
    assert.deepEqual(evDeferred.quickVerdict.blockingModules, ['secrets']);
    assert.equal(evDeferred.exitCode, 1);
    assert.match(formatSummary(evDeferred), /security:secret:src\/app\.js:42/);

    // Control: non-secret security error and low-confidence security:secret (< 0.70) stay quiet for derived quick.
    const evDeferredClean = evaluateUnifiedReport(buildFullReport({
      security: { status: 'passed', errors: 2, checks: [{ name: 'security:sqli', passed: false, severity: 'error', confidence: 0.85 }, { name: 'security:secret:docs/a.md:5', passed: false, severity: 'error', confidence: 0.30 }] },
    }), { fullExitCode: 0 });
    assert.equal(evDeferredClean.exitCode, 0);

    for (const bad of [['--suite', 'quick'], ['--suite=minimal'], ['--suite', 'full']]) {
      assert.throws(() => validateExtraArgs(bad), /always runs --suite full/);
    }
  });

  it('CONTROL 6: buildChildEnv adds website/node_modules to NODE_PATH when present and leaves it untouched when absent', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-unified-env-'));
    try {
      const absent = buildChildEnv({ NODE_PATH: '/custom/nm' }, '/tmp/r', tmp);
      assert.equal(absent.NODE_PATH, '/custom/nm');
      assert.equal(absent.GATETEST_NO_TELEMETRY, '1');
      assert.equal(absent.GATETEST_REPORT_DIR, '/tmp/r');
      const webNm = path.join(tmp, 'website', 'node_modules');
      fs.mkdirSync(webNm, { recursive: true });
      const withWeb = buildChildEnv({ NODE_PATH: '/custom/nm' }, '/tmp/r', tmp);
      assert.equal(withWeb.NODE_PATH, `/custom/nm${path.delimiter}${webNm}`);
      assert.equal(buildChildEnv({ NODE_PATH: webNm }, '/tmp/r', tmp).NODE_PATH, webNm);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

function loadYaml(text) {
  let yaml;
  try {
    yaml = require(path.join(ROOT, 'node_modules', 'js-yaml'));
  } catch {
    yaml = require('js-yaml');
  }
  return yaml.load(text);
}

/** Check GT-1.3 CI runner disk-diet invariants on a workflow YAML string. */
function ciDiskDietProblems(ymlText) {
  const problems = [];
  let wf;
  try {
    wf = loadYaml(ymlText);
  } catch (err) {
    return [`workflow YAML failed to parse: ${err.message}`];
  }
  const steps = Object.values((wf && wf.jobs) || {}).flatMap((j) => (j && j.steps) || []);
  const lanes = new Map();
  for (const s of steps) {
    for (const m of String(s.run || '').matchAll(/--lane '([\w.-]+)(?:@\d+)?=([^']*)'/g)) {
      lanes.set(m[1], m[2]);
    }
  }
  const tscCmd = lanes.get('tsc');
  if (!tscCmd) {
    problems.push('missing tsc lane');
  } else if (!/\btsc\b[^\n]*--noEmit\b[^\n]*--incremental\s+false\b/.test(tscCmd)) {
    problems.push('tsc lane must run tsc --noEmit with --incremental false so no tsconfig.tsbuildinfo is written');
  }
  const browserCmd = lanes.get('browser-tests');
  if (!browserCmd) {
    problems.push('missing browser-tests lane');
  } else {
    const trapRe = /^\s*trap\s+["']rm\s+-rf\s+[^\n]*website\/\.pw[^\n]*["']\s+EXIT\b/m;
    const trapMatch = trapRe.exec(browserCmd);
    if (!trapMatch) {
      problems.push('browser-tests lane must install an EXIT trap deleting website/.pw');
    } else {
      const installIdx = browserCmd.indexOf('playwright-chromium.sh install');
      if (installIdx >= 0 && trapMatch.index > installIdx) {
        problems.push('browser-tests EXIT trap must be registered before playwright-chromium.sh install');
      }
    }
  }
  return problems;
}

describe('[GT-1.3] CI runner disk diet (merge-gate workflow)', () => {
  const requiredChecks = require('../scripts/ops/required-checks');
  const mergeGate = Object.values(requiredChecks).find((v) => v && typeof v === 'object' && v.workflow);
  const ciRaw = fs.readFileSync(path.join(ROOT, mergeGate.workflow), 'utf8');

  it('enforces --incremental false on tsc and an EXIT trap cleaning website/.pw on browser-tests', () => {
    assert.deepEqual(ciDiskDietProblems(ciRaw), []);
  });

  it('control: catches missing --incremental false, missing EXIT trap, and late trap registration', () => {
    const withoutIncremental = ciRaw.replace(' --incremental false', '');
    assert.notEqual(withoutIncremental, ciRaw, 'tsc --incremental false anchor must exist');
    assert.ok(ciDiskDietProblems(withoutIncremental).some((p) => /--incremental false/.test(p)));

    const withoutTrap = ciRaw.replace(/^\s*trap\s+"rm\s+-rf\s+\\"\\?\$PWD\/website\/\.pw\\""\s+EXIT\r?\n/m, '');
    assert.notEqual(withoutTrap, ciRaw, 'browser-tests EXIT trap anchor must exist');
    assert.ok(ciDiskDietProblems(withoutTrap).some((p) => /EXIT trap/.test(p)));

    const lateTrap = withoutTrap.replace(
      'bash scripts/ops/playwright-chromium.sh install\n',
      'bash scripts/ops/playwright-chromium.sh install\n          trap "rm -rf \\"$PWD/website/.pw\\"" EXIT\n',
    );
    assert.notEqual(lateTrap, withoutTrap, 'late trap mutation must apply');
    assert.ok(ciDiskDietProblems(lateTrap).some((p) => /before playwright-chromium\.sh install/.test(p)));
  });

  it('browser-tests EXIT trap from ci.yml actually deletes website/.pw on both pass and failure exits', () => {
    const wf = loadYaml(ciRaw);
    const steps = Object.values(wf.jobs).flatMap((j) => j.steps || []);
    const laneMatch = steps.map((s) => String(s.run || '').match(/--lane 'browser-tests(?:@\d+)?=([^']*)'/)).find(Boolean);
    assert.ok(laneMatch, 'browser-tests lane must parse cleanly');
    const trapLine = laneMatch[1].split(/\r?\n/).find((l) => /^\s*trap\s+/.test(l));
    assert.ok(trapLine, 'browser-tests lane must contain a trap line');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-pw-trap-'));
    try {
      for (const [label, tailCmd, expectedCode] of [['pass', 'exit 0', 0], ['fail', 'exit 7', 7]]) {
        const pwDir = path.join(dir, 'website', '.pw', 'chromium-headless-shell');
        fs.mkdirSync(pwDir, { recursive: true });
        fs.writeFileSync(path.join(pwDir, 'headless_shell'), 'stub');
        const script = `set -euo pipefail\nexport PLAYWRIGHT_BROWSERS_PATH="$PWD/website/.pw"\n${trapLine.trim()}\n${tailCmd}\n`;
        const r = spawnSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', timeout: 15000 });
        assert.equal(r.status, expectedCode, `${label}: expected exit ${expectedCode}, got ${r.status}: ${r.stderr}`);
        assert.equal(fs.existsSync(path.join(dir, 'website', '.pw')), false, `${label}: website/.pw must be removed on EXIT`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
