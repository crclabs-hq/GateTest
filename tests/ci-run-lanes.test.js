'use strict';
// Control pair for scripts/ci/run-lanes.js (the merge gate's concurrent lanes)
// and a guard that .gluecron/workflows/ci.yml still runs every check it ran
// when each was its own step. The failure this prevents: "faster" CI that
// quietly stops running a check, or a lane runner that reports green when a
// lane failed or hung.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const RUNNER = path.join(ROOT, 'scripts', 'ci', 'run-lanes.js');
const CI = path.join(ROOT, '.gluecron', 'workflows', 'ci.yml');

function run(args) {
  const dir = makeTempDir('lanes-');
  const r = spawnSync(process.execPath, [RUNNER, '--log-dir', dir, '--heartbeat-ms', '60000', ...args], { encoding: 'utf8', timeout: 60000 });
  return { code: r.status, out: r.stdout + r.stderr };
}

describe('run-lanes: control pair', () => {
  it('all lanes pass: exit 0, every lane in the summary', () => {
    const r = run(['--lane', 'one=echo first-lane-output', '--lane', 'two=echo second-lane-output']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /===== lane: one \| ok/);
    assert.match(r.out, /first-lane-output/);
    assert.match(r.out, /LANES PASSED: 2 of 2/);
  });

  it('one lane fails: non-zero, the failing lane is named and its log printed, the others still ran', () => {
    const r = run(['--lane', 'good=echo good-ran', '--lane', 'bad=echo bad-evidence-line >&2; exit 7', '--lane', 'also-good=echo also-ran']);
    assert.notEqual(r.code, 0);
    assert.match(r.out, /LANES FAILED: bad\b/);
    assert.match(r.out, /lane: bad \| FAILED \(exit 7\)/);
    assert.match(r.out, /bad-evidence-line/);
    assert.match(r.out, /good-ran/);
    assert.match(r.out, /also-ran/);
    assert.doesNotMatch(r.out, /LANES FAILED:.*good/);
  });

  it('a hung lane is bounded by its timeout and reported as a failure', () => {
    const t0 = Date.now();
    const r = run(['--lane', 'hang@1=sleep 30', '--lane', 'fine=echo fine-done']);
    assert.ok(Date.now() - t0 < 20000, 'the hung lane must not hold the step for its full sleep');
    assert.notEqual(r.code, 0);
    assert.match(r.out, /lane: hang \| TIMEOUT/);
    assert.match(r.out, /TIMEOUT: lane hang exceeded 1 s/);
    assert.match(r.out, /LANES FAILED: hang\b/);
    assert.match(r.out, /fine-done/);
  });

  it('lanes really run concurrently', () => {
    const t0 = Date.now();
    const r = run(['--lane', 'a=sleep 1.5', '--lane', 'b=sleep 1.5', '--lane', 'c=sleep 1.5']);
    assert.equal(r.code, 0, r.out);
    assert.ok(Date.now() - t0 < 4000, 'three 1.5 s lanes must take about 1.5 s, not 4.5 s');
  });

  it('--max-parallel caps concurrent lanes and reports real wall-clock duration', () => {
    const t0 = Date.now();
    const r = run(['--max-parallel', '2', '--lane', 'a=sleep 1', '--lane', 'b=sleep 1', '--lane', 'c=sleep 1']);
    const elapsed = Date.now() - t0;
    assert.equal(r.code, 0, r.out);
    assert.ok(elapsed >= 1800, `expected >= 1800 ms with max-parallel 2 for three 1 s lanes, got ${elapsed} ms`);
    assert.ok(elapsed < 4500, `expected < 4500 ms with max-parallel 2, got ${elapsed} ms`);
    assert.match(r.out, /max parallel 2/);
    assert.match(r.out, /LANES PASSED: 3 of 3/);
    // Declaration order is preserved in the report
    assert.ok(r.out.indexOf('===== lane: a |') < r.out.indexOf('===== lane: b |'));
    assert.ok(r.out.indexOf('===== lane: b |') < r.out.indexOf('===== lane: c |'));
  });

  it('refuses to pass with nothing to run, and a bad spec or --max-parallel is not a pass', () => {
    assert.equal(run([]).code, 2);
    assert.equal(run(['--lane', 'no-command']).code, 2);
    assert.equal(run(['--lane', 'x=echo 1', '--lane', 'x=echo 2']).code, 2);
    assert.equal(run(['--max-parallel', '0', '--lane', 'x=echo 1']).code, 2);
    assert.equal(run(['--max-parallel', 'abc', '--lane', 'x=echo 1']).code, 2);
  });
});

// Every command the gate ran as its own step before the lanes. Each entry is
// a substring that must appear in a `run:` value of ci.yml or in a script that
// ci.yml invokes; deleting a check turns one of these red.
const EVERY_CHECK = [
  'merge-base HEAD origin/main',
  '--module noSlop --since origin/main',
  'scripts/ops/doc-impact.js --base origin/main',
  'scripts/install-workspaces.sh',
  'scripts/ops/playwright-chromium.sh install',
  'scripts/ops/playwright-chromium.sh probe',
  'npx tsc --noEmit -p .',
  'npm run lint',
  'node bin/gatetest.js --list',
  '-lt 120',
  'AKIA[0-9A-Z]{16}',
  'GATETEST_REQUIRE_BABEL=1',
  'GATETEST_REQUIRE_BROWSER=1',
  'GITHUB_ACTIONS=true CI=true GITHUB_REPOSITORY=crclabs-hq/GateTest',
  'tests/*.test.js',
  'tests/heavy/package-smoke.test.js',
  'tests/heavy/inert-fixture-sweep.test.js',
  'GATETEST_REQUIRE_PG=1',
  'tests/heavy/scan-queue-real-postgres.test.js',
  'tests/heavy/admin-session-store-pg.test.js',
  'tests/heavy/support-inbound-pg.test.js',
  'tests/heavy/installation-store-pg.test.js',
  'tests/heavy/noise-dismissals-pg.test.js',
  'tests/heavy/control-core-pg.test.js',
  'tests/heavy/db-backup-pg.test.js',
  'tests/heavy/db-migrate-pg.test.js',
  'tests/heavy/console-migrate-pg.test.js',
  'tests/heavy/control-actions-rowcount-pg.test.js',
  'tests/heavy/control-jobs-pg.test.js',
  'tests/heavy/control-search-pg.test.js',
  'tests/heavy/control-rate-pg.test.js',
  'tests/heavy/queue-events-isolation-pg.test.js',
  'tests/heavy/ci-templates-execute.test.js',
  'scripts/ci/unified-self-scan.js',
  '--shard 1/2',
  '--shard 2/2',
  "'--suite', 'full'",
  '--confidence-threshold 0.95 --parallel --skip-module lint --skip-module mutation --skip-module e2e --skip-module unitTests --skip-module dataIntegrity --skip-module cveFeed',
  'npm run build',
];

function loadWorkflow() {
  let yaml;
  try { yaml = require(path.join(ROOT, 'node_modules', 'js-yaml')); } catch { yaml = require('js-yaml'); }
  return yaml.load(fs.readFileSync(CI, 'utf8'));
}

describe('ci.yml still runs every check', () => {
  const wf = loadWorkflow();
  const steps = wf.jobs.gate.steps;
  const runs = steps.map((s) => s.run).filter(Boolean).map(String);
  const referenced = new Set();
  for (const r of runs) for (const m of r.matchAll(/scripts\/ci\/[\w.-]+\.(?:sh|js)/g)) referenced.add(m[0]);
  const corpus = runs.join('\n') + '\n' + [...referenced].map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n');

  it('one job only (a second job costs a runner seat)', () => {
    assert.deepEqual(Object.keys(wf.jobs), ['gate']);
  });

  for (const needle of EVERY_CHECK) {
    it(`runs: ${needle}`, () => assert.ok(corpus.includes(needle), `${needle} is no longer run by the gate`));
  }

  it('no check is soft-failed', () => {
    const yml = fs.readFileSync(CI, 'utf8');
    for (const st of steps) assert.ok(!('continue-on-error' in st), `${st.name} soft-fails`);
    for (const m of yml.matchAll(/--lane '([^']*)'/g)) assert.doesNotMatch(m[1], /\|\|\s*true/, m[1]);
  });

  it('every lane is declared in a run-lanes step; install, unified scan and build stay sequential; Chromium is isolated to browser-tests', () => {
    const lanes = [];
    for (const r of runs) for (const m of r.matchAll(/--lane '([\w.-]+)(?:@\d+)?=/g)) lanes.push(m[1]);
    for (const want of ['fast-suite-1', 'fast-suite-2', 'browser-tests', 'tsc', 'lint', 'modules-load', 'secrets', 'sovereign-oracles', 'pg-stores', 'pg-queue', 'app-server-untrusted', 'ci-templates', 'package-smoke', 'inert-sweep', 'unified-self-scan']) {
      assert.ok(lanes.includes(want), `lane ${want} is missing`);
    }
    const scanStep = steps.find((s) => /Self-scan and full scan/.test(s.name || ''));
    assert.ok(scanStep, 'unified self-scan + full-scan step missing');
    assert.match(String(scanStep.run || ''), /run-lanes\.js --timeout-ms 1200000/);
    assert.match(String(scanStep.run || ''), /scripts\/ci\/unified-self-scan\.js/);
    assert.ok(corpus.includes('deriveSuiteVerdictFromFull'), 'unified-self-scan must derive the quick verdict via deriveSuiteVerdictFromFull');
    const names = steps.map((s) => s.name);
    const idx = (re) => names.findIndex((n) => re.test(n));
    assert.ok(idx(/Workspace npm cache$/) >= 0, 'workspace npm cache step missing');
    assert.ok(idx(/Workspace npm cache$/) < idx(/Install all workspaces/), 'npm cache must restore before workspace install');
    assert.ok(idx(/Install all workspaces/) < idx(/Fast-fail static gate/), 'fast-fail static gate runs after install');
    assert.equal(idx(/Chromium cache/), -1, 'broken Chromium actions/cache step must not exist in ci.yml (GT-1.5)');
    assert.ok(idx(/Fast-fail static gate/) < idx(/concurrent lanes \(tests/), 'fast-fail static gate must run before heavy test lanes');
    assert.ok(idx(/Install all workspaces/) < idx(/concurrent lanes \(tests/));
    assert.equal(idx(/Chromium install/), -1, 'top-level Chromium install step must not block non-browser shards; Chromium lives inside browser-tests (GT-1.5)');
    assert.ok(idx(/Self-scan and full scan/) < idx(/Website builds clean/), 'the build writes tracked files, so it runs after the scans');
    assert.ok(idx(/concurrent lanes \(tests/) < idx(/Self-scan and full scan/), 'scans judge the tree after the test lanes');
  });

  it('unlocks Merjax Parallel Prefix Speculation and Speculative CI (no concurrency group, speculative: true, reuse-results: true)', () => {
    const checkSpeculation = (doc) => {
      const problems = [];
      if (doc['reuse-results'] !== true) problems.push('missing reuse-results: true');
      if (doc.speculative !== true) problems.push('missing speculative: true');
      if ('concurrency' in doc) problems.push('top-level concurrency group disables Parallel Prefix Speculation and Stacked Batches');
      return problems;
    };
    assert.deepEqual(checkSpeculation(wf), []);
    // Positive controls: each regression is caught.
    assert.ok(checkSpeculation({ ...wf, concurrency: { group: 'x' } }).some((p) => /concurrency/.test(p)));
    assert.ok(checkSpeculation({ ...wf, speculative: false }).some((p) => /speculative/.test(p)));
    assert.ok(checkSpeculation({ ...wf, 'reuse-results': false }).some((p) => /reuse-results/.test(p)));
  });

  it('fast-fail static gate owns tsc, lint, modules-load, secrets, sovereign-oracles without duplicating them in the heavy test step', () => {
    const fastFail = steps.find((s) => /Fast-fail static gate/.test(s.name || ''));
    const heavy = steps.find((s) => /concurrent lanes \(tests/.test(s.name || ''));
    assert.ok(fastFail && heavy, 'both fast-fail and heavy lane steps must exist');
    const lanesOf = (step) => [...String(step.run || '').matchAll(/--lane '([\w.-]+)(?:@\d+)?=/g)].map((m) => m[1]);
    const fastLanes = lanesOf(fastFail);
    const heavyLanes = lanesOf(heavy);
    for (const name of ['tsc', 'lint', 'modules-load', 'secrets', 'sovereign-oracles']) {
      assert.ok(fastLanes.includes(name), `${name} must run in the fast-fail static gate`);
      assert.ok(!heavyLanes.includes(name), `${name} must not be duplicated in the heavy test step`);
    }
    assert.ok(heavyLanes.includes('fast-suite-1') && heavyLanes.includes('fast-suite-2'), 'both sharded fast-suite lanes stay in the heavy test step');
    const installer = fs.readFileSync(path.join(ROOT, 'scripts', 'install-workspaces.sh'), 'utf8');
    assert.match(installer, /npm install --no-audit --no-fund --no-package-lock/, 'lockfile-less installs must not dirty CI with untracked package-lock.json files');
  });

  it('installer skips package.json files under tests/fixtures/ (scan input, not workspaces) and still installs real packages', () => {
    const { spawnSync } = require('node:child_process');
    const os = require('node:os');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-iw-'));
    try {
      for (const d of ['pkg-a', path.join('tests', 'fixtures', 'real', 'mismatched')]) {
        fs.mkdirSync(path.join(root, d), { recursive: true });
        fs.writeFileSync(path.join(root, d, 'package.json'), '{"name":"probe","version":"0.0.0","private":true}');
      }
      // The fixture carries a lockfile npm ci would reject; it must never be installed.
      fs.writeFileSync(path.join(root, 'tests', 'fixtures', 'real', 'mismatched', 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{"dependencies":{"absent":"1.0.0"}}}}');
      const r = spawnSync('bash', [path.join(ROOT, 'scripts', 'install-workspaces.sh'), root], { encoding: 'utf8', timeout: 120000 });
      const out = `${r.stdout}${r.stderr}`;
      assert.strictEqual(r.status, 0, out);
      assert.match(out, /installed=1 failed=0/, 'the real package is installed');
      assert.doesNotMatch(out, /tests\/fixtures/, 'no fixture directory is installed');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('heavy test step packs 2-seat 8-core runner cleanly (--max-parallel 2, 2 shards at --concurrency 3, peak <= 6 workers/job, LPT lane order)', () => {
    const EXPECTED_LANES = ['fast-suite-1', 'fast-suite-2', 'browser-tests', 'pg-stores', 'pg-queue', 'app-server-untrusted', 'ci-templates', 'package-smoke', 'inert-sweep'];
    const checkHeavyPacking = (script) => {
      const problems = [];
      if (!/--max-parallel\s+2\b/.test(script)) problems.push('missing --max-parallel 2 on heavy test step (safe for 2-seat maxSteps:2 runners)');
      const shardWorkers = [];
      for (const shard of ['1/2', '2/2']) {
        const re = new RegExp(`node scripts\\/run-tests\\.js\\s+--shard\\s+${shard.replace('/', '\\/')}\\s+--concurrency\\s+(\\d+)\\s+--timeout\\s+60000\\b`);
        const m = script.match(re);
        if (!m || Number(m[1]) !== 3) problems.push(`fast-suite shard ${shard} must run with --concurrency 3 --timeout 60000`);
        else shardWorkers.push(Number(m[1]));
      }
      if (shardWorkers.reduce((a, b) => a + b, 0) > 6) problems.push('combined shard concurrency exceeds 6 workers/job 2-seat budget');
      if (!/--lane 'pg-stores=[^\n']*--concurrency\s+2\b/.test(script)) {
        problems.push('pg-stores must stay capped at --concurrency 2');
      }
      const lanes = [...script.matchAll(/--lane '([\w.-]+)(?:@\d+)?=/g)].map((m) => m[1]);
      if (lanes.length !== EXPECTED_LANES.length || lanes.some((l, i) => l !== EXPECTED_LANES[i])) {
        problems.push(`expected 9 lanes in LPT order [${EXPECTED_LANES.join(', ')}], got [${lanes.join(', ')}]`);
      }
      return problems;
    };
    const heavy = steps.find((s) => /concurrent lanes \(tests/.test(s.name || ''));
    assert.ok(heavy, 'heavy test lane step must exist');
    const script = String(heavy.run || '');
    assert.deepEqual(checkHeavyPacking(script), []);
    // Positive controls (Doctrine #3): each regression is caught, including oversubscribed concurrency.
    assert.ok(checkHeavyPacking(script.replace('--max-parallel 2', '--max-parallel 3')).some((p) => /--max-parallel 2/.test(p)));
    assert.ok(checkHeavyPacking(script.replace('--shard 1/2 ', '')).some((p) => /shard 1\/2/.test(p)));
    assert.ok(checkHeavyPacking(script.replace('--shard 2/2 ', '')).some((p) => /shard 2\/2/.test(p)));
    assert.ok(checkHeavyPacking(script.replace('--concurrency 3 ', '--concurrency 4 ')).some((p) => /--concurrency 3/.test(p)));
    assert.ok(checkHeavyPacking(script.replace('--timeout 60000', '--timeout 30000')).some((p) => /--timeout 60000/.test(p)));
    assert.ok(checkHeavyPacking(script.replace(/--lane 'pg-stores=([^\n']*?)--concurrency 2/, "--lane 'pg-stores=$1--concurrency 4")).some((p) => /pg-stores/.test(p)));
    assert.ok(checkHeavyPacking(script.replace(/--lane 'inert-sweep=[^\n]+'/, '')).some((p) => /9 lanes/.test(p)));
    assert.ok(checkHeavyPacking(script.replace('pg-stores=', 'x-stores=').replace('package-smoke=', 'pg-stores=')).some((p) => /LPT order/.test(p)));
  });

  it('sovereign-oracles and both fast-suite shards isolate temp files via mktemp -d (no shared /tmp clobbering)', () => {
    const SHARED_TMP_PATHS = [
      '/tmp/ci-sovereign-proof.json',
      '/tmp/ci-sovereign-demo',
      '/tmp/ci-goal-proof.json',
      '/tmp/test-timings.json',
      '/tmp/test-suite.tap',
    ];
    const checkTempIsolation = (oracleCmd, suiteCmds) => {
      const problems = [];
      for (const shared of SHARED_TMP_PATHS) {
        if (oracleCmd.includes(shared)) problems.push(`sovereign-oracles writes to shared path ${shared}`);
        for (const [label, cmd] of suiteCmds) {
          if (cmd.includes(shared)) problems.push(`${label} writes to shared path ${shared}`);
        }
      }
      if (!/mktemp\s+-d/.test(oracleCmd)) problems.push('sovereign-oracles must allocate a per-invocation mktemp -d directory');
      if (!/trap\b[^\n]*\bEXIT\b/.test(oracleCmd)) problems.push('sovereign-oracles must clean up its temp dir on EXIT');
      for (const [label, cmd] of suiteCmds) {
        if (!/mktemp\s+-d/.test(cmd)) problems.push(`${label} must allocate a per-invocation mktemp -d directory`);
        if (!/trap\b[^\n]*\bEXIT\b/.test(cmd)) problems.push(`${label} must clean up its temp dir on EXIT`);
      }
      return problems;
    };
    const fastFail = steps.find((s) => /Fast-fail static gate/.test(s.name || ''));
    const heavy = steps.find((s) => /concurrent lanes \(tests/.test(s.name || ''));
    const oracleMatch = String(fastFail.run || '').match(/--lane 'sovereign-oracles(?:@\d+)?=([^']*)'/);
    const suite1Match = String(heavy.run || '').match(/--lane 'fast-suite-1(?:@\d+)?=([^']*)'/);
    const suite2Match = String(heavy.run || '').match(/--lane 'fast-suite-2(?:@\d+)?=([^']*)'/);
    assert.ok(oracleMatch && suite1Match && suite2Match, 'sovereign-oracles and both fast-suite shard commands must parse cleanly');
    const oracleCmd = oracleMatch[1];
    const suiteCmds = [['fast-suite-1', suite1Match[1]], ['fast-suite-2', suite2Match[1]]];
    assert.deepEqual(checkTempIsolation(oracleCmd, suiteCmds), []);
    // Positive controls (Doctrine #3): catch any regression back to shared /tmp paths or dropped mktemp/trap.
    assert.ok(checkTempIsolation(oracleCmd.replace('"$ORACLE_TMP/ci-goal-proof.json"', '/tmp/ci-goal-proof.json'), suiteCmds).some((p) => /\/tmp\/ci-goal-proof\.json/.test(p)));
    assert.ok(checkTempIsolation(oracleCmd, [['fast-suite-1', suite1Match[1].replace('"$SUITE_TMP/test-suite.tap"', '/tmp/test-suite.tap')], suiteCmds[1]]).some((p) => /\/tmp\/test-suite\.tap/.test(p)));
    assert.ok(checkTempIsolation(oracleCmd, [suiteCmds[0], ['fast-suite-2', suite2Match[1].replace('"$SUITE_TMP/test-timings.json"', '/tmp/test-timings.json')]]).some((p) => /\/tmp\/test-timings\.json/.test(p)));
    assert.ok(checkTempIsolation(oracleCmd.replace('mktemp -d', 'echo /tmp'), suiteCmds).some((p) => /mktemp -d/.test(p)));
    assert.ok(checkTempIsolation(oracleCmd, [['fast-suite-1', suite1Match[1].replace(/trap[^\n]+/, '')], suiteCmds[1]]).some((p) => /EXIT/.test(p)));
  });
});
