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
  const cacheStep = steps.find((s) => s && s.name === 'Workspace npm cache');
  if (!cacheStep) {
    problems.push('missing Workspace npm cache step');
  } else if (cacheStep.id !== 'npm-cache') {
    problems.push('Workspace npm cache step must declare id: npm-cache so Install all workspaces can read cache-hit');
  }

  const installStep = steps.find((s) => s && s.name === 'Install all workspaces');
  if (!installStep) {
    problems.push('missing Install all workspaces step');
  } else {
    const installRun = String(installStep.run || '');
    const installCmdIdx = installRun.indexOf('scripts/install-workspaces.sh');
    if (installCmdIdx < 0) problems.push('Install all workspaces step must run scripts/install-workspaces.sh');
    const guardedRmRe = /if\s+\[\s*"\$\{\{\s*steps\.npm-cache\.outputs\.cache-hit\s*\}\}"\s*=\s*"true"\s*\]\s*;\s*then[\s\S]*?rm\s+-rf\s+[^\n]*\.gatetest\/npm-cache[^\n]*[\s\S]*?\bfi\b/;
    const guardedMatch = guardedRmRe.exec(installRun);
    if (!guardedMatch) {
      problems.push('Install all workspaces must delete .gatetest/npm-cache strictly inside a steps.npm-cache.outputs.cache-hit == "true" guard');
    } else {
      if (installCmdIdx >= 0 && guardedMatch.index < installCmdIdx) {
        problems.push('Install all workspaces must reclaim .gatetest/npm-cache after scripts/install-workspaces.sh');
      }
      const outsideGuard = installRun.replace(guardedRmRe, '');
      if (/rm\s+-rf\s+[^\n]*\.gatetest\/npm-cache/.test(outsideGuard)) {
        problems.push('Install all workspaces must not unconditionally delete .gatetest/npm-cache on cache miss');
      }
    }
    const vscodeRmMatch = /rm\s+-rf\s+[^\n]*vscode-extension\/node_modules/.exec(installRun);
    if (!vscodeRmMatch) {
      problems.push('Install all workspaces must reclaim vscode-extension/node_modules after install');
    } else if (installCmdIdx >= 0 && vscodeRmMatch.index < installCmdIdx) {
      problems.push('Install all workspaces must reclaim vscode-extension/node_modules after scripts/install-workspaces.sh');
    }
  }

  for (const shard of ['fast-suite-1', 'fast-suite-2']) {
    const cmd = lanes.get(shard);
    if (!cmd) { problems.push(`missing ${shard} lane`); continue; }
    const runIdx = cmd.indexOf('node scripts/run-tests.js');
    const guardMatch = /df\s+-Pm\s+\.[\s\S]*?-lt\s+2048[\s\S]*?export\s+NODE_DISABLE_COMPILE_CACHE=1/.exec(cmd);
    if (!guardMatch) problems.push(`${shard} must guard NODE_DISABLE_COMPILE_CACHE=1 when df -Pm . < 2048`);
    else if (runIdx >= 0 && guardMatch.index > runIdx) problems.push(`${shard} tight-disk guard must run before node scripts/run-tests.js`);
  }

  const buildStep = steps.find((s) => s && s.name === 'Website builds clean');
  if (!buildStep) {
    problems.push('missing Website builds clean step');
  } else {
    const buildRun = String(buildStep.run || '');
    const buildCmdIdx = buildRun.indexOf('cd website && npm run build');
    if (buildCmdIdx < 0) problems.push('Website builds clean step must still run cd website && npm run build');
    const singleQuotedPwdTrap = /^\s*trap\s+'[^']*\$PWD\/website\/\.next[^']*'\s+EXIT\b/m;
    const buildTrapRe = /^\s*trap\s+"rm\s+-rf\s+[^\n]*website\/\.next[^\n]*"\s+EXIT\b/m;
    const buildTrapMatch = buildTrapRe.exec(buildRun);
    if (singleQuotedPwdTrap.test(buildRun)) {
      problems.push('Website builds clean EXIT trap must expand $PWD before cd website (use double quotes, not single quotes)');
    } else if (!buildTrapMatch) {
      problems.push('Website builds clean step must install an EXIT trap deleting website/.next');
    } else if (buildCmdIdx >= 0 && buildTrapMatch.index > buildCmdIdx) {
      problems.push('Website builds clean EXIT trap must be registered before cd website && npm run build');
    }
  }
  return problems;
}

describe('[GT-1.3] CI runner disk diet (merge-gate workflow)', () => {
  const requiredChecks = require('../scripts/ops/required-checks');
  const mergeGate = Object.values(requiredChecks).find((v) => v && typeof v === 'object' && v.workflow);
  const ciRaw = fs.readFileSync(path.join(ROOT, mergeGate.workflow), 'utf8');

  it('enforces tsc --incremental false, browser-tests website/.pw trap, cache-hit npm-cache reclaim, and website/.next trap', () => {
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

  it('control: catches missing npm-cache id, unconditional npm-cache delete, and broken website/.next EXIT trap', () => {
    const withoutId = ciRaw.replace(/^\s*id:\s*npm-cache\r?\n/m, '');
    assert.notEqual(withoutId, ciRaw, 'id: npm-cache anchor must exist');
    assert.ok(ciDiskDietProblems(withoutId).some((p) => /id: npm-cache/.test(p)));

    const unguardedRm = ciRaw.replace(
      /if\s+\[\s*"\$\{\{\s*steps\.npm-cache\.outputs\.cache-hit\s*\}\}"\s*=\s*"true"\s*\]\s*;\s*then\r?\n([\s\S]*?)^\s*fi\r?\n/m,
      '$1',
    );
    assert.notEqual(unguardedRm, ciRaw, 'cache-hit guard anchor must exist');
    assert.ok(ciDiskDietProblems(unguardedRm).some((p) => /cache-hit == "true" guard/.test(p)));

    const extraUnconditionalRm = ciRaw.replace(
      '          bash scripts/install-workspaces.sh\n',
      '          bash scripts/install-workspaces.sh\n          rm -rf "$PWD/.gatetest/npm-cache"\n',
    );
    assert.ok(ciDiskDietProblems(extraUnconditionalRm).some((p) => /unconditionally delete \.gatetest\/npm-cache/.test(p)));

    const withoutBuildTrap = ciRaw.replace(/^\s*trap\s+"rm\s+-rf\s+\\"\$PWD\/website\/\.next\\""\s+EXIT\r?\n/m, '');
    assert.notEqual(withoutBuildTrap, ciRaw, 'website/.next EXIT trap anchor must exist');
    assert.ok(ciDiskDietProblems(withoutBuildTrap).some((p) => /deleting website\/\.next/.test(p)));

    const singleQuotedBuildTrap = ciRaw.replace(
      'trap "rm -rf \\"$PWD/website/.next\\"" EXIT',
      "trap 'rm -rf \"$PWD/website/.next\"' EXIT",
    );
    assert.notEqual(singleQuotedBuildTrap, ciRaw, 'single-quoted trap mutation must apply');
    assert.ok(ciDiskDietProblems(singleQuotedBuildTrap).some((p) => /before cd website/.test(p)));

    const lateBuildTrap = withoutBuildTrap.replace(
      'cd website && npm run build',
      'cd website && npm run build\n          trap "rm -rf \\"$PWD/website/.next\\"" EXIT',
    );
    assert.ok(ciDiskDietProblems(lateBuildTrap).some((p) => /before cd website && npm run build/.test(p)));
  });

  it('Install all workspaces cache-hit block reclaims .gatetest/npm-cache ONLY on cache-hit=true (preserves on miss)', () => {
    const wf = loadYaml(ciRaw);
    const steps = Object.values(wf.jobs).flatMap((j) => j.steps || []);
    const installStep = steps.find((s) => s && s.name === 'Install all workspaces');
    assert.ok(installStep, 'Install all workspaces step must exist');
    const guardMatch = String(installStep.run || '').match(/if\s+\[\s*"\$\{\{\s*steps\.npm-cache\.outputs\.cache-hit\s*\}\}"[\s\S]*?\bfi\b/);
    assert.ok(guardMatch, 'cache-hit cleanup block must exist');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-npm-cache-diet-'));
    try {
      for (const [cacheHitValue, shouldExist] of [['true', false], ['false', true], ['', true]]) {
        const cacheDir = path.join(dir, '.gatetest', 'npm-cache', '_cacache');
        fs.mkdirSync(cacheDir, { recursive: true });
        fs.writeFileSync(path.join(cacheDir, 'tarball.tgz'), 'stub');
        const expanded = guardMatch[0].replace('${{ steps.npm-cache.outputs.cache-hit }}', cacheHitValue);
        const r = spawnSync('bash', ['-c', `set -euo pipefail\n${expanded}\n`], { cwd: dir, encoding: 'utf8', timeout: 15000 });
        assert.equal(r.status, 0, `cache-hit=${JSON.stringify(cacheHitValue)} failed: ${r.stderr}`);
        assert.equal(fs.existsSync(path.join(dir, '.gatetest', 'npm-cache')), shouldExist, `cache-hit=${JSON.stringify(cacheHitValue)}: expected exists=${shouldExist}`);
        if (!shouldExist) assert.match(r.stdout, /disk-diet: reclaimed \.gatetest\/npm-cache/);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Website builds clean EXIT trap deletes website/.next on both pass and failure exits even after cd website', () => {
    const wf = loadYaml(ciRaw);
    const steps = Object.values(wf.jobs).flatMap((j) => j.steps || []);
    const buildStep = steps.find((s) => s && s.name === 'Website builds clean');
    assert.ok(buildStep, 'Website builds clean step must exist');
    const trapLine = String(buildStep.run || '').split(/\r?\n/).find((l) => /^\s*trap\s+/.test(l));
    assert.ok(trapLine, 'Website builds clean must contain a trap line');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-next-trap-'));
    try {
      for (const [label, tailCmd, expectedCode] of [['pass', 'cd website && exit 0', 0], ['fail', 'cd website && exit 9', 9]]) {
        const nextDir = path.join(dir, 'website', '.next', 'cache', 'webpack');
        fs.mkdirSync(nextDir, { recursive: true });
        fs.writeFileSync(path.join(nextDir, '0.pack'), 'stub');
        const script = `set -euo pipefail\n${trapLine.trim()}\n${tailCmd}\n`;
        const r = spawnSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', timeout: 15000 });
        assert.equal(r.status, expectedCode, `${label}: expected exit ${expectedCode}, got ${r.status}: ${r.stderr}`);
        assert.equal(fs.existsSync(path.join(dir, 'website', '.next')), false, `${label}: website/.next must be removed on EXIT after cd website`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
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

  it('control: catches missing/early vscode-extension/node_modules reclaim and missing tight-disk compile-cache guards', () => {
    const withoutVscodeRm = ciRaw.replace(/^\s*rm\s+-rf\s+"\$PWD\/vscode-extension\/node_modules"\r?\n/m, '');
    assert.notEqual(withoutVscodeRm, ciRaw, 'vscode-extension/node_modules reclaim anchor must exist');
    assert.ok(ciDiskDietProblems(withoutVscodeRm).some((p) => /reclaim vscode-extension\/node_modules/.test(p)));

    const earlyVscodeRm = withoutVscodeRm.replace(
      '          bash scripts/install-workspaces.sh\n',
      '          rm -rf "$PWD/vscode-extension/node_modules"\n          bash scripts/install-workspaces.sh\n',
    );
    assert.ok(ciDiskDietProblems(earlyVscodeRm).some((p) => /after scripts\/install-workspaces\.sh/.test(p)));

    const withoutShard1Guard = ciRaw.replace('export NODE_DISABLE_COMPILE_CACHE=1', '# disabled');
    assert.ok(ciDiskDietProblems(withoutShard1Guard).some((p) => /fast-suite-1.*NODE_DISABLE_COMPILE_CACHE/.test(p)));
    const withoutShard2Guard = ciRaw.replace(/(export NODE_DISABLE_COMPILE_CACHE=1[\s\S]*?)export NODE_DISABLE_COMPILE_CACHE=1/, '$1# disabled');
    assert.ok(ciDiskDietProblems(withoutShard2Guard).some((p) => /fast-suite-2.*NODE_DISABLE_COMPILE_CACHE/.test(p)));
  });

  it('fast-suite tight-disk guard from ci.yml exports NODE_DISABLE_COMPILE_CACHE=1 strictly when df -Pm . < 2048', () => {
    const wf = loadYaml(ciRaw);
    const steps = Object.values(wf.jobs).flatMap((j) => j.steps || []);
    const laneMatch = steps.map((s) => String(s.run || '').match(/--lane 'fast-suite-1(?:@\d+)?=([^']*)'/)).find(Boolean);
    assert.ok(laneMatch, 'fast-suite-1 lane must parse cleanly');
    const guardMatch = laneMatch[1].match(/AVAIL_MB=[\s\S]*?\bfi\b/);
    assert.ok(guardMatch, 'tight-disk guard snippet must exist in fast-suite-1');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-tight-disk-'));
    try {
      const binDir = path.join(dir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const fakeDf = path.join(binDir, 'df');
      for (const [availMb, expectVal] of [[589, '1'], [4096, 'unset']]) {
        fs.writeFileSync(fakeDf, `#!/usr/bin/env bash\necho "Filesystem 1M-blocks Used Available Capacity Mounted on"\necho "/dev/sda1 150000 149000 ${availMb} 100% /work"\n`, { mode: 0o755 });
        const env = { ...process.env, PATH: `${binDir}:${process.env.PATH || ''}` };
        delete env.NODE_DISABLE_COMPILE_CACHE;
        const r = spawnSync('bash', ['-c', `set -euo pipefail\n${guardMatch[0]}\necho "VAL=\${NODE_DISABLE_COMPILE_CACHE:-unset}"\n`], { cwd: dir, env, encoding: 'utf8', timeout: 15000 });
        assert.equal(r.status, 0, `avail=${availMb} failed: ${r.stderr}`);
        assert.match(r.stdout, new RegExp(`^VAL=${expectVal}$`, 'm'));
        if (expectVal === '1') assert.match(r.stdout, /disk-diet: tight disk \(589 MB free < 2048 MB\), disabling NODE_COMPILE_CACHE/);
        else assert.doesNotMatch(r.stdout, /disabling NODE_COMPILE_CACHE/);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scripts/run-tests.js honors NODE_DISABLE_COMPILE_CACHE=1 and fails fast (exit 2) on startup or mid-run TMPDIR failure', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rt-phase2b-'));
    try {
      const checkCc = path.join(dir, 'cc.test.js');
      fs.writeFileSync(checkCc, "const { test } = require('node:test'); const assert = require('node:assert/strict');\ntest('cc', () => { assert.equal(process.env.EXPECT_CC === '1' ? Boolean(process.env.NODE_COMPILE_CACHE) : process.env.NODE_COMPILE_CACHE, process.env.EXPECT_CC === '1' ? true : undefined); });\n");
      const innerTmp = path.join(dir, 'tmp');
      fs.mkdirSync(innerTmp);
      const baseEnv = { ...process.env, TMPDIR: innerTmp, TMP: innerTmp, TEMP: innerTmp };
      delete baseEnv.NODE_COMPILE_CACHE;
      delete baseEnv.NODE_DISABLE_COMPILE_CACHE;

      const disabled = spawnSync(process.execPath, [RUN_TESTS, '--timeout', '5000', checkCc], { cwd: dir, env: { ...baseEnv, NODE_DISABLE_COMPILE_CACHE: '1', EXPECT_CC: '0' }, encoding: 'utf8', timeout: 20000 });
      assert.equal(disabled.status, 0, disabled.stdout + disabled.stderr);
      assert.deepEqual(fs.readdirSync(innerTmp), []);

      const enabled = spawnSync(process.execPath, [RUN_TESTS, '--timeout', '5000', checkCc], { cwd: dir, env: { ...baseEnv, EXPECT_CC: '1' }, encoding: 'utf8', timeout: 20000 });
      assert.equal(enabled.status, 0, enabled.stdout + enabled.stderr);
      assert.deepEqual(fs.readdirSync(innerTmp), []);

      // Startup unwritable TMPDIR (file path) fails fast with exit 2.
      const fileAsTmp = path.join(dir, 'not-a-dir');
      fs.writeFileSync(fileAsTmp, 'x');
      const t0 = Date.now();
      const badStart = spawnSync(process.execPath, [RUN_TESTS, '--timeout', '5000', checkCc], { cwd: dir, env: { ...baseEnv, TMPDIR: fileAsTmp, TMP: fileAsTmp, TEMP: fileAsTmp }, encoding: 'utf8', timeout: 10000 });
      assert.equal(badStart.status, 2, badStart.stdout + badStart.stderr);
      assert.match(badStart.stderr, /^run-tests:/m);
      assert.ok(Date.now() - t0 < 5000, 'startup TMPDIR failure must exit fast');

      // Mid-run makeTmp failure inside pool() kills live 20s sibling child and exits 2 fast instead of hanging.
      const slow = path.join(dir, '1-slow.test.js');
      const trigger = path.join(dir, '2-trigger.test.js');
      const third = path.join(dir, '3-third.test.js');
      fs.writeFileSync(slow, "const { test } = require('node:test'); test('slow', () => new Promise((r) => setTimeout(r, 20000)));\n");
      fs.writeFileSync(trigger, "const { test } = require('node:test'); const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path'); test('rm-root', async () => { await new Promise((r) => setTimeout(r, 100)); fs.rmSync(path.dirname(os.tmpdir()), { recursive: true, force: true }); });\n");
      fs.writeFileSync(third, "const { test } = require('node:test'); test('third', () => {});\n");
      const t1 = Date.now();
      const midRun = spawnSync(process.execPath, [RUN_TESTS, '--concurrency', '2', '--timeout', '30000', '--file-timeout', '30000', slow, trigger, third], { cwd: dir, env: baseEnv, encoding: 'utf8', timeout: 10000 });
      const elapsed = Date.now() - t1;
      assert.equal(midRun.status, 2, midRun.stdout + midRun.stderr);
      assert.match(midRun.stderr, /^run-tests:/m);
      assert.ok(elapsed < 8000, `mid-run makeTmp failure must kill live children and exit fast (took ${elapsed} ms)`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
