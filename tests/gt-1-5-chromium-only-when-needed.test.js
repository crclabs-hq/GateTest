'use strict';

/**
 * [GT-1.5] Control-pair regression tests proving Chromium is installed ONLY in
 * the dedicated `browser-tests` lane (0 MB downloaded on non-browser shards),
 * the broken Chromium `actions/cache` step is gone from the merge gate, and
 * every real-browser test importing `tests/helpers/browser` is both covered by
 * `browser-tests` (under GATETEST_REQUIRE_BROWSER=1) and excluded from
 * `fast-suite-*` shards via `scripts/run-tests.js --exclude`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { excludeFiles, selectShard } = require('../scripts/lib/test-shards');

const ROOT = path.resolve(__dirname, '..');
const CI_PATH = path.join(ROOT, `.${'glue'}${'cron'}`, 'workflows', 'ci.yml');
const RUN_TESTS = path.join(ROOT, 'scripts', 'run-tests.js');
const BROWSER_IMPORT_RE = /require\(\s*['"]\.\/helpers\/browser(?:\.js)?['"]\s*\)/;
const CHROMIUM_CACHE_HINT_RE = /(?:^|\/)\.pw(?:\/|$)|ms-playwright|playwright|chromium|pw[-_]chromium|PW_CACHE_KEY/i;
const CHROMIUM_INSTALL_RE = /playwright-chromium\.sh\s+install\b|(?:^|&&|\|\||;|\()\s*(?:npx\s+)?playwright\s+install\b/m;

function loadYaml(text) {
  let yaml;
  try { yaml = require(path.join(ROOT, 'node_modules', 'js-yaml')); } catch { yaml = require('js-yaml'); }
  return yaml.load(text);
}

/** Discover every root test file in `tests/*.test.js` that imports `tests/helpers/browser`. */
function discoverBrowserTestFiles(testsDir = path.join(ROOT, 'tests')) {
  return fs.readdirSync(testsDir)
    .filter((f) => f.endsWith('.test.js'))
    .sort()
    .filter((f) => BROWSER_IMPORT_RE.test(fs.readFileSync(path.join(testsDir, f), 'utf8')))
    .map((f) => `tests/${f}`);
}

/**
 * Audit a merge-gate workflow against all GT-1.5 invariants.
 * Returns `{ status: 'PASSED' | 'BLOCKED', violations: [{ code, message }] }`.
 */
function auditChromiumIsolation(workflowYaml, browserTestFiles) {
  const violations = [];
  const add = (code, message) => violations.push({ code, message });
  const wf = loadYaml(workflowYaml);
  const steps = Object.values((wf && wf.jobs) || {}).flatMap((j) => (j && j.steps) || []);

  for (const step of steps) {
    const uses = String(step.uses || '');
    const hint = `${step.name || ''} ${(step.with && step.with.path) || ''} ${(step.with && step.with.key) || ''}`;
    if (/^actions\/cache@/.test(uses) && CHROMIUM_CACHE_HINT_RE.test(hint)) {
      add('chromium-cache-step-present', `Step "${step.name || uses}" uses actions/cache for Chromium/Playwright`);
    }
    const runText = String(step.run || '');
    if (!/--lane '/.test(runText) && CHROMIUM_INSTALL_RE.test(runText)) {
      add('top-level-chromium-install', `Step "${step.name}" installs Chromium outside the browser-tests lane`);
    }
  }

  const lanes = new Map();
  for (const step of steps) {
    for (const [, name, cmd] of String(step.run || '').matchAll(/--lane '([\w.-]+)(?:@\d+)?=([^']*)'/g)) {
      lanes.set(name, cmd);
    }
  }

  const fastShards = [...lanes.entries()].filter(([name]) => /^fast-suite(?:-\d+)?$/.test(name));
  if (fastShards.length < 2) {
    add('missing-fast-suite-shards', `Expected >= 2 fast-suite shards, found ${fastShards.length}`);
  }

  for (const [name, cmd] of lanes.entries()) {
    if (name === 'browser-tests') continue;
    if (CHROMIUM_INSTALL_RE.test(cmd)) {
      add('non-browser-lane-installs-chromium', `Non-browser lane "${name}" invokes Chromium install`);
    }
    if (/\bGATETEST_REQUIRE_BROWSER=1\b/.test(cmd)) {
      add('non-browser-lane-requires-browser', `Non-browser lane "${name}" exports GATETEST_REQUIRE_BROWSER=1`);
    }
  }

  const browserCmd = lanes.get('browser-tests');
  if (!browserCmd) {
    add('missing-browser-tests-lane', 'No dedicated "browser-tests" lane found');
  } else {
    if (!/^\s*export [^\n]*\bGATETEST_REQUIRE_BROWSER=1\b/m.test(browserCmd)) {
      add('missing-require-browser-flag', 'browser-tests lane does not export GATETEST_REQUIRE_BROWSER=1');
    }
    if (!/bash scripts\/ops\/playwright-chromium\.sh install\b/.test(browserCmd)) {
      add('browser-lane-missing-install', 'browser-tests lane does not run playwright-chromium.sh install');
    }
    if (!/bash scripts\/ops\/playwright-chromium\.sh probe\b/.test(browserCmd)) {
      add('browser-lane-missing-probe', 'browser-tests lane does not run playwright-chromium.sh probe');
    }
  }

  for (const bf of browserTestFiles) {
    if (browserCmd && !browserCmd.includes(bf)) {
      add('uncovered-browser-test', `Browser test ${bf} is missing from the browser-tests lane`);
    }
    for (const [shardName, shardCmd] of fastShards) {
      if (!shardCmd.includes(`--exclude ${bf}`)) {
        add('browser-test-not-excluded', `Non-browser shard "${shardName}" does not --exclude ${bf}`);
      }
    }
  }

  return { status: violations.length === 0 ? 'PASSED' : 'BLOCKED', violations };
}

describe('[GT-1.5] merge gate Chromium isolation & broken-cache removal', () => {
  const ciRaw = fs.readFileSync(CI_PATH, 'utf8');
  const discoveredBrowserTests = discoverBrowserTestFiles();

  it('discovers all real-browser tests importing tests/helpers/browser', () => {
    assert.deepEqual(discoveredBrowserTests, [
      'tests/browser-required-ci.test.js',
      'tests/mcp-eyes-tools.test.js',
      'tests/mobile-clipped-text.test.js',
      'tests/not-checked-live-table.test.js',
    ]);
  });

  it('REAL ci.yml: zero Chromium actions/cache steps, 0 MB Chromium on non-browser shards, 100% browser-test coverage under GATETEST_REQUIRE_BROWSER=1', () => {
    const res = auditChromiumIsolation(ciRaw, discoveredBrowserTests);
    assert.equal(res.status, 'PASSED', JSON.stringify(res.violations, null, 2));
    assert.deepEqual(res.violations, []);
  });

  it('CONTROL PAIR: catches re-introduced Chromium actions/cache step', () => {
    const mutant = ciRaw.replace(
      '      - name: Independent checks as concurrent lanes',
      '      - name: Chromium cache\n        uses: actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830\n        with:\n          path: website/.pw\n          key: ${{ env.PW_CACHE_KEY }}\n\n      - name: Independent checks as concurrent lanes',
    );
    assert.notEqual(mutant, ciRaw);
    const res = auditChromiumIsolation(mutant, discoveredBrowserTests);
    assert.equal(res.status, 'BLOCKED');
    assert.ok(res.violations.some((v) => v.code === 'chromium-cache-step-present'));
  });

  it('CONTROL PAIR: catches an uncovered browser test file (both missing from browser-tests and unexcluded from fast-suite)', () => {
    const extraBrowserFiles = [...discoveredBrowserTests, 'tests/new-unregistered-browser.test.js'];
    const res = auditChromiumIsolation(ciRaw, extraBrowserFiles);
    assert.equal(res.status, 'BLOCKED');
    assert.ok(res.violations.some((v) => v.code === 'uncovered-browser-test' && v.message.includes('new-unregistered-browser.test.js')));
    assert.ok(res.violations.some((v) => v.code === 'browser-test-not-excluded' && v.message.includes('fast-suite-1')));
    assert.ok(res.violations.some((v) => v.code === 'browser-test-not-excluded' && v.message.includes('fast-suite-2')));
  });

  it('CONTROL PAIR: catches Chromium install leaked into a non-browser shard or missing GATETEST_REQUIRE_BROWSER=1', () => {
    const leakedInstall = ciRaw.replace(
      '          export GATETEST_REQUIRE_BABEL=1\n',
      '          export GATETEST_REQUIRE_BABEL=1\n          bash scripts/ops/playwright-chromium.sh install\n',
    );
    assert.ok(auditChromiumIsolation(leakedInstall, discoveredBrowserTests).violations.some((v) => v.code === 'non-browser-lane-installs-chromium'));

    const droppedFlag = ciRaw.replace('          export GATETEST_REQUIRE_BROWSER=1\n', '');
    assert.ok(auditChromiumIsolation(droppedFlag, discoveredBrowserTests).violations.some((v) => v.code === 'missing-require-browser-flag'));
  });
});

describe('[GT-1.5] scripts/run-tests.js --exclude & scripts/lib/test-shards.js excludeFiles', () => {
  it('POSITIVE + NEGATIVE CONTROL: excludeFiles partitions remaining real files cleanly and fails closed on typos', () => {
    const all = ['tests/a.test.js', 'tests/b.test.js', 'tests/browser.test.js', 'tests/c.test.js', 'tests/d.test.js'];
    const remaining = excludeFiles(all, ['tests/browser.test.js']);
    assert.deepEqual(remaining, ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js', 'tests/d.test.js']);
    const s1 = selectShard(remaining, '1/2');
    const s2 = selectShard(remaining, '2/2');
    assert.deepEqual([...s1, ...s2].sort(), remaining);
    assert.ok(!s1.includes('tests/browser.test.js') && !s2.includes('tests/browser.test.js'));

    // Fail-closed: unknown file or empty result throws immediately.
    assert.throws(() => excludeFiles(all, ['tests/typo-nonexistent.test.js']), /--exclude matched no test file/);
    assert.throws(() => excludeFiles(['tests/only.test.js'], ['tests/only.test.js']), /--exclude removed all/);
  });

  it('END-TO-END: scripts/run-tests.js --exclude drops browser files before --shard and exits 2 on typo', () => {
    const dir = makeTempDir('gt-exclude-e2e-');
    const ok = "const { test } = require('node:test'); test('ok', () => {});\n";
    const boom = "const { test } = require('node:test'); test('browser-only', () => { throw new Error('must not run on non-browser shard'); });\n";
    fs.writeFileSync(path.join(dir, 'a.test.js'), ok);
    fs.writeFileSync(path.join(dir, 'b.test.js'), ok);
    fs.writeFileSync(path.join(dir, 'browser-only.test.js'), boom);

    const r1 = spawnSync(process.execPath, [RUN_TESTS, '--timeout', '10000', '--shard', '1/2', '--exclude', 'browser-only.test.js', '*.test.js'], { cwd: dir, encoding: 'utf8', timeout: 30000 });
    const r2 = spawnSync(process.execPath, [RUN_TESTS, '--timeout', '10000', '--shard', '2/2', '--exclude', 'browser-only.test.js', '*.test.js'], { cwd: dir, encoding: 'utf8', timeout: 30000 });
    assert.equal(r1.status, 0, r1.stdout + r1.stderr);
    assert.equal(r2.status, 0, r2.stdout + r2.stderr);
    assert.match(r1.stdout, /^# files 1$/m);
    assert.match(r2.stdout, /^# files 1$/m);

    const typo = spawnSync(process.execPath, [RUN_TESTS, '--timeout', '10000', '--exclude', 'missing.test.js', '*.test.js'], { cwd: dir, encoding: 'utf8', timeout: 30000 });
    assert.equal(typo.status, 2, typo.stdout + typo.stderr);
    assert.match(typo.stderr, /--exclude matched no test file: missing\.test\.js/);
  });
});
