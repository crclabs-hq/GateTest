'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { resolvePrDiffScope, evaluateDiffOnlyGate, partitionDiffOnlyFindings } = require('../src/core/pr-diff-scope');

const legacy = Array.from({ length: 12 }, (_, i) => ({ file: `src/old${i}.js`, line: 3, severity: 'error', module: 'x' }));
const scoped = (files, lines) => resolvePrDiffScope({ compareApiFiles: files.map((f) => ({ filename: f, addedLines: lines })), headSha: 'a', baseSha: 'b' });

test('clean diff with many legacy findings: PASSED, backlog reported', () => {
  const scope = scoped(['src/new.js'], [1, 2]);
  assert.strictEqual(scope.status, 'scoped');
  const r = evaluateDiffOnlyGate(legacy, scope, { env: {} });
  assert.strictEqual(r.gate, 'PASSED');
  assert.strictEqual(r.legacyBacklogCount, 12);
  assert.strictEqual(r.legacyBacklog.length, 12);
});

test('diff introducing one finding blocks on exactly that one (control pair)', () => {
  const scope = scoped(['src/new.js'], [1, 2]);
  const intro = { file: 'src/new.js', line: 2, severity: 'error' };
  const r = evaluateDiffOnlyGate([...legacy, intro], scope, { env: {} });
  assert.strictEqual(r.gate, 'BLOCKED');
  assert.deepStrictEqual(r.blocking, [intro]);
  assert.strictEqual(r.legacyBacklogCount, 12);
});

test('pre-existing finding on an untouched line of a changed file is legacy', () => {
  const scope = scoped(['src/new.js'], [10]);
  const r = evaluateDiffOnlyGate([{ file: 'src/new.js', line: 2, severity: 'error' }], scope, { env: {} });
  assert.strictEqual(r.gate, 'PASSED');
  assert.strictEqual(r.legacyBacklogCount, 1);
});

test('unresolved base: not_checked note and full blocking', () => {
  const scope = resolvePrDiffScope({});
  assert.notStrictEqual(scope.status, 'scoped');
  const r = evaluateDiffOnlyGate(legacy, scope, { env: {} });
  assert.strictEqual(r.scopeStatus, 'not_checked');
  assert.match(r.note, /NOT CHECKED/);
  assert.strictEqual(r.gate, 'BLOCKED');
  assert.strictEqual(r.legacyBacklogCount, 0);
});

test('explicit opt-out blocks on everything', () => {
  const scope = scoped(['src/new.js'], [1]);
  for (const opts of [{ blockOnAll: true }, { env: { GATETEST_BLOCK_ON_ALL: '1' } }]) {
    const r = partitionDiffOnlyFindings(legacy, scope, opts);
    assert.strictEqual(r.mode, 'block-all');
    assert.strictEqual(r.blocking.length, 12);
  }
});

// ---- End-to-end: the real CLI gate over a real git fixture (GT-C.14 wiring) ----
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest.js');
const SECRET = "const k = 'AKIAIOSFODNN7EXAMPLQ'; const p = 'sk_live_4eC39HqLyjWDarjtT1zdp7dc';\n"; // merjax:allow-secret deliberate fake fixture

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.email=t@t.t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
}

function fixture(prFile) {
  const dir = makeTempDir('gt-c14-');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.gatetest/\n');
  fs.mkdirSync(path.join(dir, 'src'));
  for (let i = 1; i <= 3; i++) fs.writeFileSync(path.join(dir, 'src', `old${i}.js`), SECRET);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  git(dir, 'checkout', '-qb', 'pr');
  fs.writeFileSync(path.join(dir, 'src', 'new.js'), prFile);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'pr');
  return dir;
}

function gate(dir, env) {
  const reportDir = path.join(dir, 'out');
  const e = { ...process.env, GATETEST_NO_TELEMETRY: '1' };
  for (const k of ['GATETEST_PR_BASE', 'GATETEST_BLOCK_ON_ALL', 'GITHUB_BASE_REF', 'GITHUB_EVENT_NAME']) delete e[k];
  const r = spawnSync(process.execPath, [CLI, '--module', 'secrets', '--report-dir', reportDir], { cwd: dir, encoding: 'utf8', env: { ...e, ...env }, timeout: 90000 });
  const reports = fs.readdirSync(reportDir).filter((f) => f.endsWith('latest.json'));
  const report = JSON.parse(fs.readFileSync(path.join(reportDir, reports[0]), 'utf8'));
  return { out: r.stdout, report, baseline: report.provenance.scope.baseline };
}

test('e2e: legacy findings + clean diff => GATE PASSED, legacyBacklog reported', () => {
  const dir = fixture('const a = 1;\n');
  const r = gate(dir, { GATETEST_PR_BASE: 'main' });
  assert.match(r.out, /GATE: PASSED/);
  assert.strictEqual(r.baseline.legacyBacklog, 3);
  assert.match(r.out, /Carried: 3/);
});

test('e2e control: one introduced finding blocks, legacy stays backlog', () => {
  const dir = fixture(SECRET);
  const r = gate(dir, { GATETEST_PR_BASE: 'main' });
  assert.match(r.out, /GATE: BLOCKED/);
  assert.strictEqual(r.baseline.legacyBacklog, 3);
  assert.match(r.out, /src\/new\.js/);
});

test('e2e: unresolved base => NOT CHECKED note and full blocking; opt-out blocks everything', () => {
  const dir = fixture('const a = 1;\n');
  const bad = gate(dir, { GATETEST_PR_BASE: 'no-such-ref' });
  assert.match(bad.out, /GATE: BLOCKED/);
  assert.match(bad.baseline.note, /NOT CHECKED/);
  assert.strictEqual(bad.baseline.legacyBacklog, 0);
  const off = gate(dir, { GATETEST_PR_BASE: 'main', GATETEST_BLOCK_ON_ALL: '1' });
  assert.match(off.out, /GATE: BLOCKED/);
});

test('e2e: a PR environment alone (GITHUB_BASE_REF, pull_request) makes diff-only the default; control: no PR env and opt-out block everything', () => {
  const dir = fixture('const a = 1;\n');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'main');
  const env = { GITHUB_BASE_REF: 'main', GITHUB_EVENT_NAME: 'pull_request' };
  const pr = gate(dir, env);
  assert.match(pr.out, /GATE: PASSED/);
  assert.strictEqual(pr.baseline.legacyBacklog, 3);
  const push = gate(dir, {});
  assert.match(push.out, /GATE: BLOCKED/);
  assert.ok(!push.baseline, 'no diff-only baseline outside a PR run');
  const off = gate(dir, { ...env, GATETEST_BLOCK_ON_ALL: '1' });
  assert.match(off.out, /GATE: BLOCKED/);
  assert.ok(!off.baseline, 'opt-out leaves no diff-only baseline');
  const optIn = gate(dir, { ...env, GATETEST_PR_BASE: 'main' });
  assert.match(optIn.out, /GATE: PASSED/);
  assert.strictEqual(optIn.baseline.legacyBacklog, 3);
});

test('e2e: an option-like base ref is refused (NOT CHECKED, full blocking), never passed to git', () => {
  const dir = fixture('const a = 1;\n');
  for (const ref of ['--upload-pack=x', '-oProxyCommand=x']) {
    const r = gate(dir, { GATETEST_PR_BASE: ref });
    assert.match(r.out, /GATE: BLOCKED/);
    assert.match(r.baseline.note, /NOT CHECKED/);
    assert.strictEqual(r.baseline.legacyBacklog, 0);
  }
});

test('e2e: explicit unresolvable base is NOT CHECKED and blocks fully', () => {
  const dir = fixture('const a = 1;\n');
  const r = gate(dir, { GATETEST_PR_BASE: 'gone' });
  assert.match(r.out, /GATE: BLOCKED/);
  assert.match(r.baseline.note, /NOT CHECKED/);
});

test('legacy backlog count is idempotent per finding', () => {
  const { loadDiffOnly } = require('../src/core/baseline');
  const dir = fixture('const a = 1;\n');
  const m = loadDiffOnly(dir, { GATETEST_PR_BASE: 'main' });
  const check = { name: 'x', file: 'src/old1.js', line: 1 };
  for (let i = 0; i < 4; i++) assert.strictEqual(m.has('secrets', check, 'src/old1.js'), true);
  assert.strictEqual(m.legacyBacklogCount(), 1);
});
