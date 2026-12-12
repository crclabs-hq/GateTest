'use strict';
// GT-C.14 acceptance at scale: a repo with >= 2,000 legacy findings, produced by the
// real engine (secrets module over generated files), gets a green first PR when the
// diff introduces none, through the same CLI + PR-environment path a customer PR uses.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest.js');
const SECRET = "const k = 'AKIAIOSFODNN7EXAMPLQ'; const p = 'sk_live_4eC39HqLyjWDarjtT1zdp7dc';\n"; // merjax:allow-secret deliberate fake fixture
const LEGACY_FILES = 2100;

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.email=t@t.t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
}

function fixture(prFile) {
  const dir = makeTempDir('gt-c14-scale-');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.gatetest/\nout/\n');
  fs.mkdirSync(path.join(dir, 'src'));
  for (let i = 0; i < LEGACY_FILES; i++) fs.writeFileSync(path.join(dir, 'src', `old${i}.js`), SECRET);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  git(dir, 'checkout', '-qb', 'pr');
  fs.writeFileSync(path.join(dir, 'src', 'new.js'), prFile);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'pr');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'main');
  return dir;
}

function gate(dir, label) {
  const reportDir = path.join(dir, 'out', label);
  const env = { ...process.env, GATETEST_NO_TELEMETRY: '1', GITHUB_BASE_REF: 'main', GITHUB_EVENT_NAME: 'pull_request' };
  for (const k of ['GATETEST_PR_BASE', 'GATETEST_BLOCK_ON_ALL']) delete env[k];
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [CLI, '--module', 'secrets', '--report-dir', reportDir], { cwd: dir, encoding: 'utf8', env, timeout: 240000, maxBuffer: 1 << 28 });
  const ms = Date.now() - t0;
  const file = fs.readdirSync(reportDir).find((f) => f.endsWith('latest.json'));
  const report = JSON.parse(fs.readFileSync(path.join(reportDir, file), 'utf8'));
  return { out: r.stdout, report, baseline: report.provenance.scope.baseline, ms };
}

test('2,000+ engine-produced legacy findings: clean diff is GATE PASSED; one introduced finding blocks alone', { timeout: 560000 }, () => {
  const clean = fixture('const a = 1;\n');
  const g = gate(clean, 'clean');
  const legacy = g.baseline.legacyBacklog;
  console.log(`GT-C.14 scale: legacyBacklog=${legacy} files=${LEGACY_FILES} cleanDiffMs=${g.ms}`);
  assert.ok(legacy >= 2000, `engine produced only ${legacy} legacy findings`);
  assert.match(g.out, /GATE: PASSED/);
  assert.match(g.out, new RegExp(`Carried: ${legacy}`));

  const dirty = fixture(SECRET);
  const b = gate(dirty, 'dirty');
  console.log(`GT-C.14 scale: introduced diff legacyBacklog=${b.baseline.legacyBacklog} ms=${b.ms}`);
  assert.match(b.out, /GATE: BLOCKED/);
  assert.strictEqual(b.baseline.legacyBacklog, legacy);
  assert.match(b.out, /src\/new\.js/);
  const live = b.report.results.flatMap((m) => m.checks).filter((c) => c.passed === false && !c.suppressed && c.file);
  assert.deepStrictEqual([...new Set(live.map((c) => c.file))], ['src/new.js'], 'only the introduced finding is new');
  const carried = b.report.results.flatMap((m) => m.checks).filter((c) => c.suppressed && c.carried);
  assert.strictEqual(carried.length, legacy);
});
