'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { isPullRequestRun, resolvePrBase } = require('../src/core/pr-base');
const { collectLegacyBacklog, formatBacklog } = require('../src/core/diff-only-backlog');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest.js');
const SECRET = "const k = 'AKIAIOSFODNN7EXAMPLQ'; const p = 'sk_live_4eC39HqLyjWDarjtT1zdp7dc';\n"; // merjax:allow-secret deliberate fake fixture

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.email=t@t.t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
}

function fixture(prFile) {
  const dir = makeTempDir('gt-c14b-');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.gatetest/\nout/\n');
  fs.mkdirSync(path.join(dir, 'src'));
  for (let i = 1; i <= 3; i++) fs.writeFileSync(path.join(dir, 'src', `old${i}.js`), SECRET);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'main');
  git(dir, 'checkout', '-qb', 'pr');
  fs.writeFileSync(path.join(dir, 'src', 'new.js'), prFile);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'pr');
  return dir;
}

function cli(dir, extra, env = {}) {
  const e = { ...process.env, GATETEST_NO_TELEMETRY: '1' };
  for (const k of ['GATETEST_PR_BASE', 'GATETEST_BLOCK_ON_ALL', 'GITHUB_BASE_REF', 'GITHUB_EVENT_NAME']) delete e[k];
  return spawnSync(process.execPath, [CLI, '--module', 'secrets', '--report-dir', path.join(dir, 'out'), ...extra], { cwd: dir, encoding: 'utf8', env: { ...e, ...env }, timeout: 90000 });
}

test('pr-base: PR runs resolve a base; plain runs and opt-out do not (control pair)', () => {
  const dir = fixture('const a = 1;\n');
  assert.strictEqual(isPullRequestRun({ GITHUB_EVENT_NAME: 'pull_request' }), true);
  assert.strictEqual(isPullRequestRun({ GITHUB_EVENT_NAME: 'push' }), false);
  assert.strictEqual(resolvePrBase({ projectRoot: dir, env: { GITHUB_BASE_REF: 'main' } }).ref, 'origin/main');
  assert.strictEqual(resolvePrBase({ projectRoot: dir, env: {} }), null);
  assert.strictEqual(resolvePrBase({ projectRoot: dir, env: { GITHUB_BASE_REF: 'main', GATETEST_BLOCK_ON_ALL: '1' } }), null);
  assert.strictEqual(resolvePrBase({ projectRoot: dir, env: { GATETEST_PR_BASE: 'x' } }).ref, 'x');
  assert.strictEqual(resolvePrBase({ projectRoot: dir, env: {}, force: true }).ref, 'origin/main');
});

test('--backlog lists the legacy findings as ADVISORY and the gate passes on a clean diff', () => {
  const r = cli(fixture('const a = 1;\n'), ['--backlog']);
  assert.match(r.stdout, /GATE: PASSED/);
  assert.match(r.stdout, /Legacy backlog \(ADVISORY, not blocking\): 3 finding/);
  assert.match(r.stdout, /src\/old1\.js/);
  assert.doesNotMatch(r.stdout, /src\/new\.js:/);
});

test('--backlog control: an introduced finding still blocks, backlog still lists legacy only', () => {
  const r = cli(fixture(SECRET), ['--backlog']);
  assert.match(r.stdout, /GATE: BLOCKED/);
  assert.match(r.stdout, /Legacy backlog \(ADVISORY, not blocking\): 3 finding/);
});

test('--backlog with opt-out says NOT CHECKED, never an empty "0 findings" pass', () => {
  const r = cli(fixture('const a = 1;\n'), ['--backlog'], { GATETEST_BLOCK_ON_ALL: '1' });
  assert.match(r.stdout, /Legacy backlog: NOT CHECKED/);
});

test('formatBacklog / collectLegacyBacklog: pure shapes', () => {
  const summary = { baseline: { diffOnly: true, scopeStatus: 'scoped' }, results: [{ module: 'm', checks: [{ name: 'a', file: 'f.js', line: 2, carried: true }, { name: 'b', file: 'g.js' }, { name: 'c', passed: true, carried: true }] }] };
  assert.deepStrictEqual(collectLegacyBacklog(summary).map((i) => i.file), ['f.js']);
  assert.match(formatBacklog(summary).join('\n'), /1 finding\(s\)[\s\S]*f\.js:2/);
  assert.match(formatBacklog({ baseline: {} }).join('\n'), /NOT CHECKED/);
});

// CI-env regression (PR #11860): a pull_request env must not turn a run that has no distinct diff into a silent pass.
test('PR env: base equal to HEAD, or a subdirectory project, resolves no base (full blocking), control: a real branch diff does', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { resolvePrBase } = require('../src/core/pr-base');
  const g = (d, ...a) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: d, encoding: 'utf8' });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gt-c14-pr-')));
  try {
    g(dir, 'init', '-q', '-b', 'main');
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'a.js'), '1\n');
    g(dir, 'add', '.'); g(dir, 'commit', '-qm', 'one');
    g(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const env = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'main' };
    assert.strictEqual(resolvePrBase({ projectRoot: dir, env }), null, 'HEAD == origin/main: nothing to diff');
    fs.writeFileSync(path.join(dir, 'sub', 'b.js'), '2\n');
    g(dir, 'add', '.'); g(dir, 'commit', '-qm', 'two');
    const base = resolvePrBase({ projectRoot: dir, env });
    assert.ok(base && /main/.test(base.ref), 'control: a real PR diff resolves the base');
    assert.strictEqual(resolvePrBase({ projectRoot: path.join(dir, 'sub'), env }), null, 'subdirectory project: paths would not line up');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
