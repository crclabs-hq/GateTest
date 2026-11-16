'use strict';

// The Stop hook (.claude/scripts/sweep.sh) wakes the model with exit 2. On
// exit 2 Claude Code hands the model STDERR only, so findings printed to
// stdout were swallowed and every red sweep read "No stderr output"
// (measured 2026-11-06). These tests run the real script against a stub
// repository: a clean tree at a remote's main, so only the owner-docs check
// runs, and that check is a stub whose exit code each test chooses.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const SWEEP = path.join(__dirname, '..', '.claude', 'scripts', 'sweep.sh');

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function stubRepo(docsExit) {
  const dir = makeTempDir('sweep-hook-');
  fs.mkdirSync(path.join(dir, '.claude', 'scripts'), { recursive: true });
  fs.copyFileSync(SWEEP, path.join(dir, '.claude', 'scripts', 'sweep.sh'));
  fs.mkdirSync(path.join(dir, 'scripts', 'ops'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'scripts', 'ops', 'session-end-docs.js'),
    `process.stdout.write('LEDGER.json asOf is stale\\n'); process.exit(${docsExit});\n`,
  );
  git(dir, 'init', '-q');
  git(dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.');
  git(dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'stub');
  git(dir, 'update-ref', 'refs/remotes/origin/main', git(dir, 'rev-parse', 'HEAD'));
  return dir;
}

function runSweep(dir) {
  // A private USER keeps the rewake counter (/tmp/gatetest-sweep-count-$USER)
  // apart from a real session's.
  const user = `sweep-test-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const r = spawnSync('bash', [path.join(dir, '.claude', 'scripts', 'sweep.sh')], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, USER: user },
  });
  fs.rmSync(`/tmp/gatetest-sweep-count-${user}.txt`, { force: true });
  return r;
}

describe('sweep.sh: findings reach the model', () => {
  it('a red sweep exits 2 with its findings on stderr, not stdout', () => {
    const r = runSweep(stubRepo(1));
    assert.strictEqual(r.status, 2);
    assert.match(r.stderr, /Never-idle sweep found issues/);
    assert.match(r.stderr, /LEDGER\.json asOf is stale/);
    assert.strictEqual(r.stdout, '');
  });

  it('control: a green sweep exits 0 and says nothing', () => {
    const r = runSweep(stubRepo(0));
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.stderr, '');
    assert.strictEqual(r.stdout, '');
  });
});
