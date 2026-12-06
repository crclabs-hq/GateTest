'use strict';
/**
 * Real-browser tests must RUN in CI, not skip — and nowhere may a skip be
 * silent.
 *
 * Measured 2026-10-25: the Gluecron merge gate (.gluecron/workflows/ci.yml)
 * installed no browser, so the real-browser tests (tests/mcp-eyes-tools.test.js
 * capture_screenshot, tests/mobile-clipped-text.test.js ×2) skipped on every
 * gate run and no log said why: run 453 `# skipped 5`, the same tree with a
 * browser `# skipped 2`.
 *
 * The design these tests hold in place:
 *   1. tests/helpers/browser.js is the one SKIP-or-FAIL decision:
 *      GATETEST_REQUIRE_BROWSER=1 fails, unset skips with the reason.
 *   2. scripts/ops/playwright-chromium.sh is the one Chromium install, used
 *      by the merge gate, the npm publish and the Website E2E nightly.
 *   3. Every Gluecron workflow that runs the root suite installs Chromium
 *      first and sets GATETEST_REQUIRE_BROWSER=1.
 *   4. No browser test skips by itself, around the helper.
 * Each workflow rule runs on the real file AND on a deliberately broken copy.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir, tempDirEnv } = require('./helpers/tmp-dir');
const { REQUIRE_ENV, browserRequired, browserUnavailable, loadPlaywright, requiredMessage } = require('./helpers/browser');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = 'scripts/ops/playwright-chromium.sh';
const HAVE_BASH = spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;
const HAVE_WEBSITE_PW = fs.existsSync(path.join(ROOT, 'website', 'node_modules', 'playwright-core', 'browsers.json'));

function loadYaml(text) {
  let yaml;
  try { yaml = require(path.join(ROOT, 'node_modules', 'js-yaml')); } catch { yaml = require('js-yaml'); }
  return yaml.load(text);
}
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const stripComments = (text) => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

/** A fake node:test context that records what the helper did. */
function fakeT() {
  const calls = [];
  return { calls, skip: (msg) => calls.push(msg) };
}

describe('tests/helpers/browser.js — the one SKIP-or-FAIL decision', () => {
  it('unset, empty and 0 mean "may skip"; 1 means "must run"', () => {
    assert.equal(browserRequired({}), false);
    assert.equal(browserRequired({ [REQUIRE_ENV]: '' }), false);
    assert.equal(browserRequired({ [REQUIRE_ENV]: '0' }), false);
    assert.equal(browserRequired({ [REQUIRE_ENV]: '1' }), true);
  });

  it('NEGATIVE CONTROL — a typo (true, yes) throws instead of silently meaning "skip"', () => {
    for (const v of ['true', 'yes', ' 1']) {
      assert.throws(() => browserRequired({ [REQUIRE_ENV]: v }), /must be 1 .* or 0\/unset/);
    }
  });

  it('without the flag a missing browser SKIPS, and the skip carries the reason', () => {
    const t = fakeT();
    browserUnavailable(t, 'chromium.launch failed: Executable doesn\'t exist', {});
    assert.deepEqual(t.calls, ['no browser: chromium.launch failed: Executable doesn\'t exist']);
  });

  it('with GATETEST_REQUIRE_BROWSER=1 a missing browser FAILS with the reason, and never skips', () => {
    const t = fakeT();
    assert.throws(() => browserUnavailable(t, 'chromium.launch failed: boom', { [REQUIRE_ENV]: '1' }), (err) => {
      assert.equal(err.message, requiredMessage('chromium.launch failed: boom'));
      assert.match(err.message, /GATETEST_REQUIRE_BROWSER=1 but the real browser could not run: chromium\.launch failed: boom/);
      assert.match(err.message, /playwright-chromium\.sh/);
      return true;
    });
    assert.deepEqual(t.calls, []);
  });

  it('loadPlaywright resolves the engine\'s Playwright (root, else website/) or says why not', () => {
    const { playwright, reason } = loadPlaywright();
    if (playwright) {
      assert.equal(typeof playwright.chromium.launch, 'function');
      assert.equal(reason, null);
    } else {
      assert.match(reason, /playwright is not resolvable from the root or website\//);
    }
  });
});

// The real browser test file, run with a browsers path that holds nothing:
// the same file skips (with the reason) without the flag and fails with it.
describe('a real browser test with no browser: skip locally, fail under the flag', { skip: !loadPlaywright().playwright && 'playwright is not installed here (website/ npm ci), so the launch path cannot be reached' }, () => {
  const runFile = (env) => {
    const empty = makeTempDir('gt-no-browser-');
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'run-tests.js'), '--timeout', '60000', 'tests/mobile-clipped-text.test.js'], {
      cwd: ROOT, encoding: 'utf8', env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: empty, [REQUIRE_ENV]: '', ...env },
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };

  it('POSITIVE CONTROL — unset: exit 0, both tests skipped and listed with the launch error', () => {
    const { code, out } = runFile({});
    assert.equal(code, 0, out);
    assert.match(out, /^# skipped 2$/m);
    assert.match(out, /# skipped tests listed 2 /);
    assert.match(out, /mobile-clipped-text\.test\.js › clipped text at 375px › fires: [^\n]* — no browser: chromium\.launch failed: /);
  });

  it('GATETEST_REQUIRE_BROWSER=1: exit 1, both tests FAIL with the reason, none skipped', () => {
    const { code, out } = runFile({ [REQUIRE_ENV]: '1' });
    assert.equal(code, 1, out);
    assert.match(out, /^# fail 2$/m);
    assert.match(out, /^# skipped 0$/m);
    assert.match(out, /GATETEST_REQUIRE_BROWSER=1 but the real browser could not run: chromium\.launch failed/);
  });
});

describe(`${SCRIPT} — the one Chromium install`, () => {
  const text = read(SCRIPT);

  it('installs headless shell into website/.pw by default, never with --with-deps (apt as root fails on the runner)', () => {
    const code = stripComments(text);
    assert.match(code, /PLAYWRIGHT_BROWSERS_PATH="\$\{PLAYWRIGHT_BROWSERS_PATH:-\$ROOT\/website\/\.pw\}"/);
    assert.match(code, /npx playwright install chromium --only-shell\)/);
    assert.doesNotMatch(code, /--with-deps/);
    assert.match(code, /^set -euo pipefail$/m);
  });

  it('usage error: exit 2 with the subcommands named', { skip: !HAVE_BASH && 'bash not available' }, () => {
    const r = spawnSync('bash', [SCRIPT, 'nope'], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /key\|install\|probe/);
  });

  it('key: pw-chromium-shell-<@playwright/test version>-r<chromium-headless-shell revision>-linux, printed and appended to $GITHUB_ENV', { skip: (!HAVE_BASH && 'bash not available') || (!HAVE_WEBSITE_PW && 'website/node_modules not installed (npm ci in website/)') }, () => {
    const envFile = path.join(makeTempDir('gt-pw-key-'), 'github_env');
    fs.writeFileSync(envFile, '');
    const r = spawnSync('bash', [SCRIPT, 'key'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, GITHUB_ENV: envFile } });
    assert.equal(r.status, 0, r.stderr);
    const lock = JSON.parse(read('website/package-lock.json'));
    const version = lock.packages['node_modules/@playwright/test'].version;
    const revision = JSON.parse(read('website/node_modules/playwright-core/browsers.json')).browsers.find((b) => b.name === 'chromium-headless-shell').revision;
    const key = `pw-chromium-shell-${version}-r${revision}-linux`;
    assert.match(r.stdout, new RegExp(`^cache key: ${key.replace(/\./g, '\\.')}$`, 'm'));
    assert.equal(fs.readFileSync(envFile, 'utf8'), `PW_CACHE_KEY=${key}\n`);
  });

  it('probe: exit 1 and says so when the browsers path holds no Chromium', { skip: (!HAVE_BASH && 'bash not available') || (!loadPlaywright().playwright && 'playwright is not installed here') }, () => {
    const empty = makeTempDir('gt-pw-probe-');
    // A launch leaves playwright-artifacts-* dirs in TMPDIR: point it at a dir this file owns.
    const r = spawnSync('bash', [SCRIPT, 'probe'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...tempDirEnv(makeTempDir('gt-pw-probe-tmp-')), PLAYWRIGHT_BROWSERS_PATH: empty } });
    assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /chromium launch FAILED/);
    assert.match(r.stderr, /did not launch headless/);
  });

  it('probe: exit 0 where a browser is installed (FAILS under GATETEST_REQUIRE_BROWSER=1 when none is)', (t) => {
    if (!HAVE_BASH) return browserUnavailable(t, 'bash not available to run the probe');
    const r = spawnSync('bash', [SCRIPT, 'probe'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...tempDirEnv(makeTempDir('gt-pw-probe-tmp-')) } });
    if (r.status !== 0) return browserUnavailable(t, `${SCRIPT} probe exited ${r.status}: ${String(r.stderr).trim().split('\n').pop()}`);
    assert.match(r.stdout, /^chromium launched: /m);
  });
});

// --- the workflows ------------------------------------------------------------

const SUITE_RE = /scripts\/run-tests\.js[^\n]*tests\/\*\.test\.js/;

/** Steps of every job in a workflow, in order. */
function stepsOf(text) {
  const wf = loadYaml(text);
  return Object.values((wf && wf.jobs) || {}).flatMap((j) => j.steps || []);
}

/**
 * The merge gate: key → cache → install+probe, all before the first suite
 * step; the install hands PLAYWRIGHT_BROWSERS_PATH on only after the probe;
 * every suite step sets GATETEST_REQUIRE_BROWSER=1.
 */
function gateProblems(text) {
  const problems = [];
  let steps;
  try { steps = stepsOf(text); } catch (err) { return [`did not parse: ${err.message}`]; }
  const idx = (name) => steps.findIndex((s) => s.name === name);
  const key = idx('Chromium cache key');
  const cache = idx('Chromium cache');
  const install = idx('Chromium install and launch probe');
  const suites = steps.map((s, i) => [s, i]).filter(([s]) => SUITE_RE.test(String(s.run || '')));
  if (!suites.length) problems.push('no step runs the root suite');
  if (key < 0 || !/^bash scripts\/ops\/playwright-chromium\.sh key$/.test(String(steps[key].run).trim())) problems.push('no "Chromium cache key" step running the shared script');
  if (cache < 0) problems.push('no "Chromium cache" step');
  else {
    const c = steps[cache];
    if (!/^actions\/cache@/.test(String(c.uses))) problems.push('the Chromium cache is not actions/cache');
    if (!c.with || c.with.path !== 'website/.pw') problems.push('the cache path is not website/.pw (the e2e nightly\'s)');
    if (!c.with || c.with.key !== '${{ env.PW_CACHE_KEY }}') problems.push('the cache key is not ${{ env.PW_CACHE_KEY }}');
    // Review of PR 7006 (e7152c09): a prefix restore brings back an older
    // revision after a Playwright upgrade, the install adds the new one beside
    // it, and the saved cache grows by a browser per upgrade. Exact key only.
    if (c.with && ('restore-keys' in c.with || 'restoreKeys' in c.with)) problems.push('the Chromium cache has restore-keys — a prefix restore grows website/.pw with stale revisions; use the exact key only');
  }
  if (install < 0) problems.push('no "Chromium install and launch probe" step');
  else {
    const run = String(steps[install].run || '');
    const i = run.indexOf('playwright-chromium.sh install');
    const p = run.indexOf('playwright-chromium.sh probe');
    const e = run.indexOf('>> "$GITHUB_ENV"');
    if (i < 0) problems.push('the install step does not run the shared install');
    if (p < 0) problems.push('the install step does not run the launch probe');
    if (!/^\s*set -euo pipefail/m.test(run)) problems.push('the install step has no set -e, so a failed install would fall through');
    if (!/export PLAYWRIGHT_BROWSERS_PATH="\$PWD\/website\/\.pw"/.test(run)) problems.push('the install step does not use website/.pw');
    if (e < 0 || !/PLAYWRIGHT_BROWSERS_PATH=\$PLAYWRIGHT_BROWSERS_PATH" >> "\$GITHUB_ENV"/.test(run)) problems.push('the install step does not hand PLAYWRIGHT_BROWSERS_PATH to the later steps');
    else if (e < i || e < p) problems.push('the browsers path is handed on before the install and the probe succeeded');
  }
  for (const [s, i] of suites) {
    if (!(key >= 0 && cache > key && install > cache && i > install)) problems.push(`"${s.name}" runs before the Chromium steps`);
    if (!/^\s*export GATETEST_REQUIRE_BROWSER=1\b/m.test(String(s.run))) problems.push(`"${s.name}" does not export GATETEST_REQUIRE_BROWSER=1`);
  }
  return problems;
}

describe('.gluecron/workflows/ci.yml — the merge gate runs the browser tests', () => {
  const raw = read('.gluecron/workflows/ci.yml');

  it('holds every rule', () => {
    assert.deepEqual(gateProblems(raw), []);
  });

  it('control: each rule fires on a deliberately broken copy', () => {
    const broken = [
      [raw.replace('          export GATETEST_REQUIRE_BROWSER=1\n          echo "required: GATETEST_REQUIRE_BABEL=1 GATETEST_REQUIRE_BROWSER=1 PLAYWRIGHT_BROWSERS_PATH=${PLAYWRIGHT_BROWSERS_PATH:-unset (the Chromium step handed none on)}"\n          node scripts/run-tests.js --concurrency 4 --timeout 60000 --timings "$SUITE_TMP/test-timings.json" --slowest 15 tests/*.test.js 2>&1 | tee "$SUITE_TMP/test-suite.tap"', '          node scripts/run-tests.js --concurrency 4 --timeout 60000 tests/*.test.js 2>&1 | tee "$SUITE_TMP/test-suite.tap"'), /"Independent checks as concurrent lanes[^"]*" does not export GATETEST_REQUIRE_BROWSER=1/],
      [raw.replace('          key: ${{ env.PW_CACHE_KEY }}\n', '          key: ${{ env.PW_CACHE_KEY }}\n          restore-keys: |\n            pw-chromium-\n'), /restore-keys/],
      [raw.replace('          bash scripts/ops/playwright-chromium.sh probe\n', ''), /does not run the launch probe/],
      [raw.replace('          bash scripts/ops/playwright-chromium.sh install\n', '          echo skipped\n'), /does not run the shared install/],
      [raw.replace('          echo "PLAYWRIGHT_BROWSERS_PATH=$PLAYWRIGHT_BROWSERS_PATH" >> "$GITHUB_ENV"\n', ''), /does not hand PLAYWRIGHT_BROWSERS_PATH/],
      [raw.replace('          path: website/.pw', '          path: ~/.cache/ms-playwright'), /cache path is not website\/\.pw/],
      [raw.replace('run: bash scripts/ops/playwright-chromium.sh key', 'run: echo "PW_CACHE_KEY=x" >> "$GITHUB_ENV"'), /no "Chromium cache key" step/],
      [raw.replace('          set -euo pipefail\n          START=$(date +%s)\n', '          START=$(date +%s)\n'), /no set -e/],
    ];
    for (const [mutant, expect] of broken) {
      assert.notEqual(mutant, raw, `mutation applied: ${expect}`);
      const problems = gateProblems(mutant);
      assert.ok(problems.some((p) => expect.test(p)), `must flag ${expect}; got: ${problems.join(' | ') || '(none)'}`);
    }
  });
});

/** Any other workflow that runs the root suite: install + probe, then the flag, in the suite's own step. */
function suiteStepProblems(text) {
  const problems = [];
  for (const s of stepsOf(text).filter((x) => SUITE_RE.test(String(x.run || '')))) {
    const run = String(s.run);
    const at = run.search(SUITE_RE);
    const flag = run.search(/^\s*export [^\n]*\bGATETEST_REQUIRE_BROWSER=1\b/m);
    const install = run.indexOf('playwright-chromium.sh install');
    const probe = run.indexOf('playwright-chromium.sh probe');
    if (flag < 0 || flag > at) problems.push(`"${s.name}" does not export GATETEST_REQUIRE_BROWSER=1 before the suite`);
    if (install < 0 || install > at || probe < 0 || probe > at) problems.push(`"${s.name}" does not install and probe Chromium before the suite`);
    if (!/^\s*set -euo pipefail/m.test(run)) problems.push(`"${s.name}" has no set -e, so a failed install would fall through to the suite`);
  }
  return problems;
}

describe('every Gluecron workflow that runs the root suite applies the same rule', () => {
  const dir = path.join(ROOT, '.gluecron', 'workflows');
  const files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();

  it('the suite runs only in the merge gate and the npm publish — a new one must join this rule', () => {
    const running = files.filter((f) => stepsOf(read(`.gluecron/workflows/${f}`)).some((s) => SUITE_RE.test(String(s.run || ''))));
    assert.deepEqual(running, ['ci.yml', 'publish.yml']);
  });

  it('publish.yml installs, probes and requires the browser before the suite', () => {
    assert.deepEqual(suiteStepProblems(read('.gluecron/workflows/publish.yml')), []);
  });

  // Review of PR 7006 (e7152c09): one transient CDN error must not fail a
  // release, and a second must. The step's own text runs under bash with the
  // Chromium script, sleep and the suite stubbed; the stub's install fails as
  // many times as asked.
  function runPublishSuiteStep(installFailures) {
    const step = stepsOf(read('.gluecron/workflows/publish.yml')).find((s) => SUITE_RE.test(String(s.run || '')));
    assert.ok(step, 'publish.yml has a suite step');
    const dir = makeTempDir('gt-publish-retry-');
    try {
      const log = path.join(dir, 'calls');
      const stub = [
        'sleep() { echo "sleep $*" >> "$CALLS"; }',
        'bash() {',
        '  if [ "$1" = "scripts/ops/playwright-chromium.sh" ]; then',
        '    echo "chromium $2" >> "$CALLS"',
        '    if [ "$2" = "install" ]; then',
        '      n=$(grep -c "^chromium install$" "$CALLS")',
        '      [ "$n" -gt "$FAILS" ] || return 1',
        '    fi',
        '    return 0',
        '  fi',
        '  command bash "$@"',
        '}',
        'node() { echo "suite ran" >> "$CALLS"; }',
      ].join('\n');
      const r = spawnSync('bash', ['-c', `${stub}\n${step.run}`], {
        cwd: dir, encoding: 'utf8', env: { ...process.env, ...tempDirEnv(dir), CALLS: log, FAILS: String(installFailures) },
      });
      const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
      return { status: r.status, calls, out: r.stdout + r.stderr };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  it('publish.yml retries the Chromium install once, and stays fail-closed after the retry', () => {
    const ok = runPublishSuiteStep(0);
    assert.equal(ok.status, 0, ok.out);
    assert.deepEqual(ok.calls, ['chromium install', 'chromium probe', 'suite ran']);

    const once = runPublishSuiteStep(1);
    assert.equal(once.status, 0, once.out);
    assert.deepEqual(once.calls, ['chromium install', 'sleep 10', 'chromium install', 'chromium probe', 'suite ran']);
    assert.match(once.out, /chromium: install failed; retrying once in 10 s/);

    const twice = runPublishSuiteStep(2);
    assert.notEqual(twice.status, 0, 'a second install failure fails the release step');
    assert.deepEqual(twice.calls, ['chromium install', 'sleep 10', 'chromium install'], 'neither the probe nor the suite runs');
  });

  it('control: publish.yml without the flag, or without the install, is flagged', () => {
    const raw = read('.gluecron/workflows/publish.yml');
    const noFlag = raw.replace('export PLAYWRIGHT_BROWSERS_PATH="$PWD/website/.pw" GATETEST_REQUIRE_BROWSER=1', 'export PLAYWRIGHT_BROWSERS_PATH="$PWD/website/.pw"');
    // Every install call goes (the first attempt and its one retry).
    const noInstall = raw.split('playwright-chromium.sh install').join('playwright-chromium.sh status');
    assert.notEqual(noFlag, raw);
    assert.notEqual(noInstall, raw);
    assert.ok(suiteStepProblems(noFlag).some((p) => /GATETEST_REQUIRE_BROWSER=1/.test(p)));
    assert.ok(suiteStepProblems(noInstall).some((p) => /install and probe/.test(p)));
  });

  it('the e2e nightly, the gate and the publish install Chromium through the one script (no private copy)', () => {
    for (const f of files) {
      const code = stripComments(read(`.gluecron/workflows/${f}`));
      // The command, not the words: e2e.yml's NOT CHECKED line names it in an echo.
      assert.doesNotMatch(code, /(^\s*|&&\s*|\(\s*|;\s*)npx playwright install\b/m, `${f} installs Chromium itself instead of via ${SCRIPT}`);
    }
    const cmd = /(^\s*|&&\s*|\(\s*|;\s*)npx playwright install\b/m;
    assert.match('          if ! (cd website && npx playwright install chromium); then', cmd, 'control: the old inline install is caught');
    assert.doesNotMatch('            echo "chromium: npx playwright install chromium failed"', cmd, 'control: a message naming it is not');
    for (const f of ['ci.yml', 'publish.yml', 'e2e.yml']) {
      assert.match(read(`.gluecron/workflows/${f}`), /bash scripts\/ops\/playwright-chromium\.sh install/, f);
    }
  });
});

// --- no browser test skips around the helper ----------------------------------

/** A skip whose own text is about a browser, written outside the helper. */
const OWN_BROWSER_SKIP = /\bt\.skip\(\s*[`'"][^`'"]*(browser|chromium|playwright)|\{\s*skip\s*:?[^}]*(browser|chromium|playwright)[^}]*\}/i;

/** Files allowed to carry the shape, each with its reason. */
const OWN_SKIP_ALLOW = new Map([
  ['run-tests.test.js', 'writes a runtime t.skip into a FIXTURE file to prove the runner lists it; no browser is involved'],
]);

function ownBrowserSkips(source) {
  return source.split('\n').filter((l) => !/^\s*\/\//.test(l) && OWN_BROWSER_SKIP.test(l));
}

describe('every real-browser test goes through tests/helpers/browser.js', () => {
  it('no test file skips on a missing browser by itself', () => {
    const offenders = [];
    for (const f of fs.readdirSync(path.join(ROOT, 'tests')).filter((x) => x.endsWith('.test.js') && x !== 'browser-required-ci.test.js' && !OWN_SKIP_ALLOW.has(x))) {
      const hits = ownBrowserSkips(read(`tests/${f}`));
      if (hits.length) offenders.push(`${f}: ${hits[0].trim()}`);
    }
    assert.deepEqual(offenders, []);
  });

  it('the known browser tests use the helper', () => {
    for (const f of ['tests/mcp-eyes-tools.test.js', 'tests/mobile-clipped-text.test.js']) {
      assert.match(read(f), /require\('\.\/helpers\/browser'\)/, f);
      assert.match(read(f), /browserUnavailable\(t, /, f);
    }
  });

  it('control: the pre-2026-10-25 shapes are caught', () => {
    assert.equal(ownBrowserSkips("    if (r === null) return t.skip('browser did not launch');").length, 1);
    assert.equal(ownBrowserSkips("      t.skip(`no browser in this environment: ${text}`);").length, 1);
    assert.equal(ownBrowserSkips("const skip = !chromium && 'playwright not available'; describe('x', { skip: !chromium && 'playwright not available' }, () => {});").length, 1);
    assert.equal(ownBrowserSkips("    browserUnavailable(t, text.split('\\n')[0]);").length, 0);
  });
});
