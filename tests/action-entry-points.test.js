'use strict';

// =============================================================================
// EVERY ENTRY POINT action.yml CALLS SHIPS IN @gatetest/cli.
// =============================================================================
// The public thin action (crclabs-hq/gatetest-action) runs the published npm
// package, which ships only what package.json "files" lists. Until 2026-10-16
// the helper steps — grade, PR summary comment, auto-fix, inline suggestions,
// issue tracking — were scripts/ files the package did not ship, so on the
// thin action every one of them printed "not available in this version".
//
// The contract, pinned here:
//   1. action.yml runs each helper as `${GATETEST_BIN} <step>` — never a
//      script path — and every step it names is in src/core/action-steps.js
//      (and every step there is used, so the table cannot rot).
//   2. `npm pack --dry-run --json` contains bin/gatetest.js, the step table
//      and every step's script. (tests/tarball-requires.test.js already
//      proves each packed file's relative requires resolve inside the pack.)
//   3. From a copy of ONLY the packed files, `gatetest <step>` runs: the
//      grade step reads a report, and every other step answers "skipped,
//      here is why" instead of crashing or falling into the scan flow.
// =============================================================================

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ACTION_YML = fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8');

/** The `gatetest <step>` subcommands action.yml invokes (flags excluded). */
function stepsActionYmlCalls(text) {
  const out = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    for (const m of line.matchAll(/\$\{GATETEST_BIN\}\s+([a-z][a-z-]*)\b/g)) out.add(m[1]);
  }
  return out;
}

let packed = null;
/** `npm pack --dry-run --json` file list, computed once per run (it is slow). */
function packedFiles() {
  if (packed) return packed;
  if (!fs.existsSync(path.join(ROOT, 'dist', 'gatetest.js'))) {
    const b = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-dist.mjs')], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
    assert.equal(b.status, 0, `build-dist failed:\n${b.stdout}\n${b.stderr}`);
  }
  const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['pack', '--dry-run', '--json', '--ignore-scripts'],
    { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, `npm pack --dry-run failed:\n${r.stderr}`);
  const json = JSON.parse(r.stdout.slice(r.stdout.indexOf('[')));
  packed = new Set(json[0].files.map((f) => f.path.replace(/\\/g, '/')));
  return packed;
}

describe('action.yml calls only entry points the npm package ships', () => {
  let files;
  let ACTION_STEPS;
  before(() => {
    ({ ACTION_STEPS } = require('../src/core/action-steps'));
    files = packedFiles();
  });

  it('every helper step is a `gatetest <step>` subcommand — no script path, no inline copy', () => {
    assert.doesNotMatch(ACTION_YML, /scripts\/[\w-]+\.js/, 'a step calls a script by path; call `${GATETEST_BIN} <step>` so the thin action can run it too');
    // The grade used to be computed inline by `node -e "require(<script>)
    // .computeGrade(...)"` — a second definition the thin action could not mirror.
    assert.doesNotMatch(ACTION_YML, /computeGrade|require\(process\.argv\[1\]\)/, 'the grade comes from `gatetest grade`, not inline code');
  });

  it('every step action.yml calls is defined in src/core/action-steps.js, and every defined step is called', () => {
    const called = stepsActionYmlCalls(ACTION_YML);
    // The two engine module runs are flags (`--module mutation`), not steps.
    const expected = new Set(Object.keys(ACTION_STEPS));
    assert.deepEqual([...called].sort(), [...expected].sort());
  });

  it('npm pack ships compiled dist/gatetest.js bundling all Action steps with zero raw src/ or scripts/ leaks', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.bin.gatetest, 'dist/gatetest.js');
    assert.ok(files.has('dist/gatetest.js'), 'dist/gatetest.js missing from the npm tarball');
    const rawLeaks = [...files].filter((f) => /^src\//.test(f) || /^scripts\//.test(f));
    assert.deepEqual(rawLeaks, [], `compiled tarball must not ship raw src/ or scripts/: ${rawLeaks.join(', ')}`);
  });

  it('each step script exports the function the table names', () => {
    for (const [name, step] of Object.entries(ACTION_STEPS)) {
      const mod = require(path.join(ROOT, step.script));
      assert.equal(typeof mod[step.export], 'function', `${name}: ${step.script} must export ${step.export}()`);
    }
  });

  it('`gatetest --help` lists the steps', () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'gatetest.js'), '--help'], { encoding: 'utf8', env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });
    for (const name of Object.keys(ACTION_STEPS)) assert.match(r.stdout, new RegExp(`\\b${name}\\b`), name);
  });
});

describe('the steps run from the packed files alone (what npx installs)', () => {
  let tmp;
  let pkgDir;
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-packed-'));
    pkgDir = path.join(tmp, 'package');
    for (const rel of packedFiles()) {
      const dest = path.join(pkgDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(ROOT, rel), dest);
    }
    // Dependencies resolve through NODE_PATH from the repo's install (see
    // runPacked), as npm would provide them beside the package.
    const reportDir = path.join(tmp, 'work', '.gatetest', 'reports');
    fs.mkdirSync(reportDir, { recursive: true });
    fs.writeFileSync(path.join(reportDir, 'gatetest-report-latest.json'), JSON.stringify({
      summary: { modules: { total: 10, passed: 9 }, checks: { errors: 1, warnings: 2 } },
    }));
  });
  after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  /** Run `gatetest <args>` from the packed compiled copy, with a clean CI-less env. */
  function runPacked(args, extraEnv = {}) {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, NODE_PATH: path.join(ROOT, 'node_modules'),
      GATETEST_NO_TELEMETRY: '1', ...extraEnv };
    return spawnSync(process.execPath, [path.join(pkgDir, pkg.bin.gatetest), ...args],
      { cwd: path.join(tmp, 'work'), encoding: 'utf8', env, timeout: 60_000 });
  }

  it('gatetest grade prints "<grade> <score>" for the latest report', () => {
    const r = runPacked(['grade']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'B 87'); // 90 base − 3 for one error
  });

  it('gatetest grade prints nothing and says why when there is no report', () => {
    const r = runPacked(['grade', '--report', 'missing.json']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), '');
    assert.match(r.stderr, /not checked: no JSON report/);
  });

  for (const [step, why] of [
    ['comment-summary', /only posts on pull_request/],
    ['suggestions', /only pull_request triggers/],
    ['track-non-fixable', /GITHUB_TOKEN not present/],
    ['ci-fix', /disabled \(no ANTHROPIC_API_KEY\)/],
  ]) {
    it(`gatetest ${step} runs, exits 0 and says why it posted nothing`, () => {
      const r = runPacked([step], { GITHUB_EVENT_NAME: 'push' });
      assert.equal(r.status, 0, r.stderr);
      assert.match(`${r.stdout}${r.stderr}`, why);
      assert.doesNotMatch(`${r.stdout}${r.stderr}`, /GATE:|Scanning|modules loaded/i, `${step} fell through to the scan flow`);
    });
  }
});
