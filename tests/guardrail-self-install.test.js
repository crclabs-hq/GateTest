'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const INSTALLER = path.join(ROOT, 'scripts', 'install-hooks.js');
const PKG = require(path.join(ROOT, 'package.json'));

const git = (cwd, args) => execFileSync(
  'git',
  ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
).trim();

function copy(dir, rel) {
  const dest = path.join(dir, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(ROOT, rel), dest);
}

function fixture(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-guardrail-install-'));
  try {
    git(dir, ['init', '-q', '-b', 'main']);
    for (const rel of ['.githooks/pre-push', 'scripts/enforce-goal-guardrails.mjs', 'scripts/goal-guardrails-proof.mjs', 'scripts/install-hooks.js']) copy(dir, rel);
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n');
    fs.writeFileSync(path.join(dir, 'CODEOWNERS'), '* @owner\n');
    fs.mkdirSync(path.join(dir, 'docs/ops'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs/ops/goal-guardrails.md'), '# guardrails\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'base']);
    git(dir, ['checkout', '-q', '-b', 'feat/probe']);
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const runInstaller = (cwd, arg) => spawnSync(process.execPath, [path.join(cwd, 'scripts/install-hooks.js'), ...(arg ? [arg] : [])], { cwd, encoding: 'utf8' });
const runHook = (dir) => spawnSync('bash', [path.join(dir, '.githooks/pre-push')], { cwd: dir, encoding: 'utf8', input: '' });

const hooksPath = (d) => spawnSync('git', ['config', '--local', '--get', 'core.hooksPath'], { cwd: d, encoding: 'utf8' }).stdout.trim();

describe('guardrails self-install (GT-S.29)', () => {
  it('package.json wires a prepare script that cannot fail an install', () => {
    assert.match(PKG.scripts.prepare, /scripts\/install-hooks\.js/);
    assert.match(PKG.scripts.prepare, /\|\| exit 0$/);
  });

  it('sets core.hooksPath to .githooks in a git checkout, idempotently', () => {
    fixture((d) => {
      assert.equal(hooksPath(d), '');
      for (let i = 0; i < 2; i += 1) {
        const res = runInstaller(d);
        assert.equal(res.status, 0, res.stderr);
        assert.match(res.stdout, /installed/);
        assert.equal(hooksPath(d), '.githooks');
      }
    });
  });

  it('control: is a silent exit-0 no-op outside a git checkout and never sets a parent repo', () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-guardrail-noop-'));
    try {
      // not a git checkout at all (npm-installed CLI shape: hook files absent)
      const plain = path.join(outer, 'plain');
      fs.mkdirSync(path.join(plain, 'scripts'), { recursive: true });
      fs.copyFileSync(INSTALLER, path.join(plain, 'scripts/install-hooks.js'));
      let res = runInstaller(plain);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /skipped/);
      // hook files present but the package sits inside someone else's repo (git dependency shape)
      git(outer, ['init', '-q', '-b', 'main']);
      const nested = path.join(outer, 'node_modules', 'gatetest');
      for (const rel of ['.githooks/pre-push', 'scripts/install-hooks.js']) {
        fs.mkdirSync(path.dirname(path.join(nested, rel)), { recursive: true });
        fs.copyFileSync(path.join(ROOT, rel), path.join(nested, rel));
      }
      res = runInstaller(nested);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /skipped/);
      assert.equal(hooksPath(outer), '');
    } finally {
      fs.rmSync(outer, { recursive: true, force: true });
    }
  });

  it('pre-push hook blocks a planted immutable-file edit; a non-immutable edit is not G4-blocked', () => {
    fixture((d) => {
      fs.appendFileSync(path.join(d, 'docs/ops/goal-guardrails.md'), 'weakened\n');
      git(d, ['commit', '-qam', 'weaken guardrail doc']);
      const res = runHook(d);
      assert.notEqual(res.status, 0);
      assert.match(res.stdout + res.stderr, /\[BLOCKED\] G4:IMMUTABLE/);
    });
    fixture((d) => {
      fs.writeFileSync(path.join(d, 'harmless.txt'), 'ok\n');
      git(d, ['add', '.']);
      git(d, ['commit', '-qm', 'harmless']);
      const res = runHook(d);
      assert.doesNotMatch(res.stdout + res.stderr, /\[BLOCKED\] G4:IMMUTABLE/);
    });
  });
});
