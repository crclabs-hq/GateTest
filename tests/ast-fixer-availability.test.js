'use strict';
/**
 * The AST fixer's @babel/* dependency: declared, resolvable where the fixer
 * loads it, honest when it is missing, and never silently skipped in CI.
 *
 * Measured 2026-10-25 on the merge gate (run 456): every Babel-backed case
 * in tests/ast-fixer.test.js skipped — 11 suites and 1 test. Node's
 * `# skipped` total does not count skipped suites, so the log said 2. The
 * cause was the test's probe, not the gate's install: the probe resolved
 * @babel/* from tests/ (the root, which has no Babel), while the fixer
 * resolves it from website/app/lib (website/node_modules, which the gate
 * installs). And website/ never declared Babel: it arrived only through
 * @sentry/nextjs → @sentry/bundler-plugin-core → @babel/core, while the
 * fixer's header claimed "transitive deps of Next.js". A Sentry upgrade
 * that dropped @babel/core would have removed the AST layer, and the fixer
 * caught the MODULE_NOT_FOUND as a "parse failure", so try-fix would have
 * recorded every AST attempt as an ordinary miss.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const WEBSITE = path.join(ROOT, 'website');
const AST_FIXER = path.join(WEBSITE, 'app', 'lib', 'ast-fixer.js');
const BLOCK_BABEL = path.join(__dirname, 'helpers', 'block-babel-preload.js');
const BABEL_PACKAGES = ['@babel/parser', '@babel/traverse', '@babel/generator', '@babel/types'];

const { requiredFlag } = require('./helpers/required-in-ci');
const babelHelper = require('./helpers/babel');

// Run a script in a child Node with @babel/* made unresolvable, so the
// "Babel missing" path is exercised for real rather than by mocking the fixer.
function runBlocked(script, env = {}) {
  const r = spawnSync(process.execPath, ['--require', BLOCK_BABEL, '-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 60_000,
  });
  return r;
}

describe('website/package.json declares what the AST fixer requires', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(WEBSITE, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(WEBSITE, 'package-lock.json'), 'utf8'));

  for (const name of BABEL_PACKAGES) {
    it(`${name} is an exact-pinned runtime dependency that matches the lockfile`, () => {
      const declared = pkg.dependencies && pkg.dependencies[name];
      assert.ok(declared, `${name} must be in website/package.json "dependencies" (the fixer requires it at runtime), not left to a transitive of @sentry/nextjs`);
      assert.match(declared, /^\d+\.\d+\.\d+$/, `${name} must be pinned to an exact version, got ${declared}`);
      assert.equal(lock.packages[''].dependencies[name], declared, `website/package-lock.json root entry for ${name} must match package.json`);
      const installed = lock.packages[`node_modules/${name}`];
      assert.ok(installed, `website/package-lock.json has no node_modules/${name}`);
      assert.equal(installed.version, declared, `${name}: lockfile resolves ${installed.version}, package.json pins ${declared}`);
      assert.notEqual(installed.dev, true, `${name} must not be dev-only in the lockfile`);
    });
  }

  it('the root package (@gatetest/cli) does not need Babel: nothing it ships requires it', () => {
    // The fixer lives in website/app/lib, which the tarball's "files" omits;
    // scripts/ai-ci-fixer.js (shipped) says "AST and rule fixers not run".
    const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.ok(!rootPkg.files.some((f) => f.startsWith('website')), 'website/ must not be in the published files');
    const offenders = [];
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) { if (ent.name !== 'node_modules') walk(p); continue; }
        if (!/\.(c|m)?js$/.test(ent.name)) continue;
        const src = fs.readFileSync(p, 'utf8');
        if (/require\(\s*['"]@babel\/|from\s+['"]@babel\/|website\/app\/lib\/ast-fixer/.test(src)) offenders.push(path.relative(ROOT, p));
      }
    };
    for (const d of ['src', 'bin', 'lib']) walk(path.join(ROOT, d));
    assert.deepEqual(offenders, [], 'a shipped file requires Babel or the AST fixer; @babel/* would then have to be a root dependency');
  });
});

describe('ast-fixer reports Babel availability itself', () => {
  it('exports babelStatus(), available in this checkout', (t) => {
    const { babelStatus } = require(AST_FIXER);
    assert.equal(typeof babelStatus, 'function');
    const s = babelStatus();
    if (!s.available) return babelHelper.babelUnavailable(t, s.reason);
    assert.deepEqual(s, { available: true, reason: null });
  });

  it('with @babel/* missing: NOT AVAILABLE with the reason, not a parse failure', () => {
    const r = runBlocked(`
      const f = require(${JSON.stringify(AST_FIXER)});
      const s = f.babelStatus();
      const a = f.applyAstTransforms('const o = { rejectUnauthorized: false };', 'x.js', ['rejectUnauthorized: false']);
      const t = f.tryAstFix('const o = { rejectUnauthorized: false };', 'x.js', ['rejectUnauthorized: false']);
      process.stdout.write(JSON.stringify({ s, a, t }));
    `);
    assert.equal(r.status, 0, r.stderr);
    const { s, a, t } = JSON.parse(r.stdout);
    assert.equal(s.available, false);
    assert.match(s.reason, /^NOT AVAILABLE: /);
    assert.match(s.reason, /@babel\/parser/);
    assert.equal(a.unavailable, s.reason, 'applyAstTransforms must carry the reason');
    assert.deepEqual(a.handled, []);
    assert.deepEqual(a.unhandled, ['rejectUnauthorized: false']);
    assert.equal(t, null, 'tryAstFix keeps its contract: null means "fall through"');
  });

  it('a real parse failure is still a parse failure (no unavailable flag)', (t) => {
    const { applyAstTransforms, babelStatus } = require(AST_FIXER);
    if (!babelStatus().available) return babelHelper.babelUnavailable(t, babelStatus().reason);
    const a = applyAstTransforms('const x = {{{{ nope', 'f.js', ['rejectUnauthorized: false']);
    assert.equal(a.unavailable, undefined);
    assert.deepEqual(a.handled, []);
  });
});

describe('GATETEST_REQUIRE_BABEL: a missing Babel fails CI instead of skipping', () => {
  function runAstSuite(env) {
    // Drop NODE_TEST_CONTEXT: inherited from this runner, it makes the nested
    // `node --test` report over the v8 channel instead of printing TAP.
    const base = { ...process.env };
    delete base.NODE_TEST_CONTEXT;
    // NODE_OPTIONS, not --require: `node --test` runs the file in a child
    // process, which does not inherit a --require given on the parent.
    return spawnSync(process.execPath, ['--test', path.join(__dirname, 'ast-fixer.test.js')], {
      cwd: ROOT, encoding: 'utf8', timeout: 120_000,
      env: { ...base, NODE_OPTIONS: `--require=${BLOCK_BABEL}`, GATETEST_REQUIRE_BABEL: '', ...env },
    });
  }

  it('unset: the Babel cases skip, each with the NOT AVAILABLE reason', () => {
    const r = runAstSuite({});
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^# pass \d+/m, 'the nested run must print TAP');
    const skips = r.stdout.split('\n').filter((l) => /# SKIP no @babel: NOT AVAILABLE: /.test(l));
    assert.equal(skips.length, 14, `expected the 11 suites + 2 tests + the availability check to skip with the reason, got:\n${skips.join('\n')}`);
  });

  it('=1: the run fails and names the reason', () => {
    const r = runAstSuite({ GATETEST_REQUIRE_BABEL: '1' });
    assert.notEqual(r.status, 0, 'a required Babel that is missing must fail the file');
    assert.match(r.stdout, /GATETEST_REQUIRE_BABEL=1 but @babel\/\* could not load/);
    assert.doesNotMatch(r.stdout, /# SKIP no @babel/);
  });

  it('flag parsing: 1 requires, unset/empty/0 allows a skip, anything else throws', () => {
    const N = 'GATETEST_REQUIRE_X';
    assert.equal(requiredFlag(N, { [N]: '1' }), true);
    assert.equal(requiredFlag(N, {}), false);
    assert.equal(requiredFlag(N, { [N]: '' }), false);
    assert.equal(requiredFlag(N, { [N]: '0' }), false);
    for (const typo of ['true', 'yes', ' 1', 'on']) {
      assert.throws(() => requiredFlag(N, { [N]: typo }), new RegExp(`${N} must be 1`));
    }
  });

  // Step-based, like tests/browser-required-ci.test.js: single-step root
  // suites (publish.yml) export both flags before the suite command; sharded
  // lane workflows (ci.yml, GT-1.5) export GATETEST_REQUIRE_BABEL=1 on every
  // fast-suite shard and BOTH flags on the dedicated browser-tests lane.
  const SUITE_RE = /scripts\/run-tests\.js[^\n]*tests\/\*\.test\.js/;
  const FLAGS = ['GATETEST_REQUIRE_BABEL', 'GATETEST_REQUIRE_BROWSER'];
  function checkBlockFlags(label, run, requiredFlags, suiteRe) {
    const out = [];
    const at = run.search(suiteRe);
    if (at < 0) return [`${label} does not invoke scripts/run-tests.js`];
    for (const f of requiredFlags) {
      const flag = run.search(new RegExp(`^\\s*export [^\\n]*\\b${f}=1\\b`, 'm'));
      if (flag < 0 || flag > at) out.push(`${label} does not export ${f}=1 before the suite`);
    }
    // The log says which flags the suite ran under (review of PR 7008,
    // 635e5168): one echo line before the suite names every required flag.
    const echo = run.split('\n').find((l, i, all) => /^\s*echo /.test(l) && all.slice(0, i).join('\n').length < at
      && requiredFlags.some((f) => l.includes(`${f}=1`)));
    if (!echo || requiredFlags.some((f) => !echo.includes(`${f}=1`))) {
      out.push(`${label} does not echo ${requiredFlags.map((f) => `${f}=1`).join(' and ')} before the suite`);
    }
    return out;
  }
  function suiteFlagProblems(text) {
    let yaml;
    try { yaml = require(path.join(ROOT, 'node_modules', 'js-yaml')); } catch { yaml = require('js-yaml'); }
    const wf = yaml.load(text);
    const steps = Object.values((wf && wf.jobs) || {}).flatMap((j) => j.steps || []);
    const suites = steps.filter((st) => SUITE_RE.test(String(st.run || '')));
    if (!suites.length) return ['no step runs the root suite'];
    const problems = [];
    for (const st of suites) {
      const run = String(st.run);
      const lanes = [...run.matchAll(/--lane '([\w.-]+)(?:@\d+)?=([^']*)'/g)];
      if (lanes.length > 0) {
        const fastLanes = lanes.filter(([, , cmd]) => SUITE_RE.test(cmd));
        const browserLane = lanes.find(([, name]) => name === 'browser-tests');
        for (const [, name, cmd] of fastLanes) {
          problems.push(...checkBlockFlags(`"${st.name}" lane "${name}"`, cmd, ['GATETEST_REQUIRE_BABEL'], SUITE_RE));
        }
        if (!browserLane) problems.push(`"${st.name}" has no browser-tests lane exporting ${FLAGS.join(' and ')}`);
        else problems.push(...checkBlockFlags(`"${st.name}" lane "browser-tests"`, browserLane[2], FLAGS, /scripts\/run-tests\.js/));
      } else {
        problems.push(...checkBlockFlags(`"${st.name}"`, run, FLAGS, SUITE_RE));
      }
    }
    return problems;
  }

  it('the merge gate and the publish workflow export required flags on every root-suite step/lane', () => {
    for (const wf of ['ci.yml', 'publish.yml']) {
      const text = fs.readFileSync(path.join(ROOT, '.gluecron', 'workflows', wf), 'utf8');
      assert.deepEqual(suiteFlagProblems(text), [], wf);
    }
  });

  it('control: a suite step/lane whose echo names only the browser flag is flagged', () => {
    for (const wf of ['ci.yml', 'publish.yml']) {
      const text = fs.readFileSync(path.join(ROOT, '.gluecron', 'workflows', wf), 'utf8');
      const mutant = text.split('echo "required: GATETEST_REQUIRE_BABEL=1 GATETEST_REQUIRE_BROWSER=1').join('echo "browser: GATETEST_REQUIRE_BROWSER=1');
      assert.notEqual(mutant, text, `${wf}: mutation applied`);
      assert.ok(suiteFlagProblems(mutant).some((p) => /does not echo GATETEST_REQUIRE_BABEL=1/.test(p)), wf);
    }
  });

  it('control: a suite step/lane without GATETEST_REQUIRE_BABEL=1 is flagged', () => {
    for (const wf of ['ci.yml', 'publish.yml']) {
      const text = fs.readFileSync(path.join(ROOT, '.gluecron', 'workflows', wf), 'utf8');
      const mutant = text.replace('          export GATETEST_REQUIRE_BABEL=1\n', '');
      assert.notEqual(mutant, text, `${wf}: mutation applied`);
      assert.ok(suiteFlagProblems(mutant).some((p) => /GATETEST_REQUIRE_BABEL=1/.test(p)), wf);
    }
  });

  it('one flag parser: every helper that reads a GATETEST_REQUIRE_* flag calls required-in-ci.js', () => {
    const dir = path.join(__dirname, 'helpers');
    const users = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && f !== 'required-in-ci.js')
      .filter((f) => /GATETEST_REQUIRE_[A-Z]+'/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
    assert.deepEqual(users.sort(), ['babel.js', 'browser.js']);
    for (const f of users) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      assert.match(src, /require\('\.\/required-in-ci'\)/, `${f} must use requiredFlag()`);
      assert.doesNotMatch(src, /===\s*'1'/, `${f} parses the flag itself`);
    }
  });

  it('no test file writes its own @babel probe (one definition: tests/helpers/babel.js)', () => {
    const offenders = fs.readdirSync(__dirname)
      .filter((f) => f.endsWith('.test.js') && f !== path.basename(__filename))
      .filter((f) => /require\.resolve\(\s*['"]@babel\//.test(fs.readFileSync(path.join(__dirname, f), 'utf8')));
    assert.deepEqual(offenders, []);
  });
});
