'use strict';
/**
 * A customer ran every documented command against 1.63.0. Real CLI, one test
 * per defect, each with the control that must stay as it was.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest.js');
const BASE = { PATH: process.env.PATH, GATETEST_NO_TELEMETRY: '1', TMPDIR: process.env.TMPDIR };
const cli = (args, opts = {}) => spawnSync(process.execPath, [BIN, ...args], { env: { ...BASE, ...(opts.env || {}) }, encoding: 'utf8', cwd: opts.cwd, timeout: 120000 });
const repo = () => {
  const dir = makeTempDir('gt-papercut-');
  fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\nmodule.exports = a;\n');
  return dir;
};

test('doctor: no GateTest-server variable warning, no retired host or frozen repo in any hint', () => {
  const r = cli(['--doctor-quick', '--project', repo()]);
  const out = r.stdout + r.stderr;
  assert.doesNotMatch(out, /NEXT_PUBLIC_BASE_URL/);
  assert.doesNotMatch(out, /vercel|crclabs-hq/i);
  assert.match(out, /@gatetest\/cli/, 'control: the hints name the npm package');
});

test('bare "doctor": exit 2 with a hint, and no scan starts', () => {
  const r = cli(['doctor', '--project', repo()]);
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /--doctor/);
  assert.doesNotMatch(r.stdout + r.stderr, /Scanning|Quality Assurance Gate/);
});

test('control: the explicit "scan" subcommand still scans', () => {
  const r = cli(['scan', '--module', 'syntax', '--project', repo()]);
  assert.notStrictEqual(r.status, 2, r.stderr);
  assert.match(r.stdout, /Quality Assurance Gate/);
});

test('--ci-init merjax writes the compatibility-named template; help lists merjax; nonsense is still rejected', () => {
  const dir = makeTempDir('gt-ci-');
  const r = cli(['--ci-init', 'merjax', '--project', dir]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(dir, '.gluecron', 'workflows', 'gatetest.yml'))); // retired-ok: the workflow directory's compatibility name
  assert.match(cli(['--help']).stdout, /merjax/);
  assert.notStrictEqual(cli(['--ci-init', 'nonsense', '--project', dir]).status, 0);
});

test('fix --apply --offline exits 2 like GATETEST_OFFLINE=1', () => {
  const flag = cli(['fix', '--apply', '--offline', '--project', repo()]);
  const env = cli(['fix', '--apply', '--project', repo()], { env: { GATETEST_OFFLINE: '1' } });
  assert.strictEqual(flag.status, 2);
  assert.strictEqual(env.status, 2);
  assert.match(flag.stderr, /offline mode/);
});

test('--parallel: every module status is on its own line, named', () => {
  const r = cli(['--module', 'syntax,secrets', '--parallel', '--project', repo()]);
  const lines = r.stdout.split('\n').filter((l) => /\[(PASS|FAIL|SKIP)\]/.test(l));
  assert.ok(lines.length >= 2, r.stdout);
  for (const l of lines) {
    assert.match(l, /\[DONE\] \w+ .*\[(PASS|FAIL|SKIP)\]/, l);
    assert.strictEqual((l.match(/\[(PASS|FAIL|SKIP)\]/g) || []).length, 1, 'one status per line');
  }
  assert.doesNotMatch(r.stdout, /\[RUN\]/);
});

test('control: a serial run keeps "[RUN] name [PASS]" on one line', () => {
  const r = cli(['--module', 'syntax', '--project', repo()]);
  assert.match(r.stdout, /\[RUN\] syntax .*\[PASS\]/);
});

test('--diff with 0 changed files says so; a diff with a changed file does not', () => {
  const dir = repo();
  const git = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('init', '-q'); git('config', 'user.email', 'a@b.c'); git('config', 'user.name', 'a');
  git('add', '-A'); git('commit', '-qm', 'i');
  const clean = cli(['--diff', '--module', 'syntax', '--project', dir]);
  assert.match(clean.stdout, /0 files changed: no changed file was scanned/);
  fs.writeFileSync(path.join(dir, 'a.js'), 'const b = 2;\nmodule.exports = b;\n');
  const dirty = cli(['--diff', '--module', 'syntax', '--project', dir]);
  assert.doesNotMatch(dirty.stdout, /0 files changed/);
});

test('verify-report: a missing report file is reported before the missing key', () => {
  const r = cli(['verify-report', path.join(makeTempDir('gt-vr-'), 'nope.json')]);
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /file not found/);
  assert.doesNotMatch(r.stderr, /no key/);
});
