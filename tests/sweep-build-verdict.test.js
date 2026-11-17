'use strict';

// How the Stop-hook sweep (.claude/scripts/sweep.sh) reads the website build
// step's exit code. Review of c93da2fd: sweep.sh tested `-eq 1`, so a crash
// (127 command not found, 143 SIGTERM, 2 a bash usage error) counted as a
// pass, and exit 10 (another build was running) recorded nothing, so the
// sweep could say "all green" with the build never judged. Only 0 is a pass.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HELPER = path.join(__dirname, '..', '.claude', 'scripts', 'sweep-verdict.sh');
const SWEEP = path.join(__dirname, '..', '.claude', 'scripts', 'sweep.sh');

function finding(rc, errs = '    some error') {
  const r = spawnSync('bash', ['-c', 'source "$1"; sweep_build_finding "$2" "$3"', 'verdict', HELPER, String(rc), errs], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout;
}

describe('sweep build verdict — only an explicit pass is a pass', () => {
  it('CONTROL: exit 0 is a pass and records nothing', () => {
    assert.strictEqual(finding(0), '');
  });

  it('exit 1, the build failed: a failing finding with the error lines', () => {
    const f = finding(1, '    Type error: x');
    assert.match(f, /Website build failing/);
    assert.match(f, /Type error: x/);
  });

  for (const rc of [2, 127, 128, 137, 143, 255]) {
    it(`exit ${rc} (a crash, a signal or a usage error) fails the sweep, never a pass`, () => {
      const f = finding(rc, '');
      assert.match(f, /Website build failing/);
      assert.match(f, new RegExp(`exit ${rc}`));
      if (rc > 128) assert.match(f, new RegExp(`signal ${rc - 128}`));
    });
  }

  it('exit 10, another build was running: recorded as NOT CHECKED, not as green and not as failing', () => {
    const f = finding(10, '');
    assert.match(f, /Website build NOT CHECKED/);
    assert.doesNotMatch(f, /failing/);
  });

  it('sweep.sh runs the step through sweep_build_step and reads no exit code itself', () => {
    const src = fs.readFileSync(SWEEP, 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    assert.match(src, /findings\+="\$\(sweep_build_step "\$REPO" [^)]*\)"/);
    assert.doesNotMatch(src, /sweep-build\.sh|build_rc|\[\s*"\$\?"\s*-eq\s*1\s*\]/);
  });
});

// Review of 18e6c449 (FAIL): the code that captures the build's exit code was
// covered only by a text match, and a build killed by a signal was never run.
// These run the real step (sweep_build_step -> sweep-build.sh) with a stub
// `npx` first on PATH; the stub is the "build" and decides how it ends.
describe('sweep build step, end to end — a crash is a failure, only a pass is a pass', () => {
  const { makeTempDir } = require('./helpers/tmp-dir');
  function step(stubBody, { holdLock = false } = {}) {
    const dir = makeTempDir('sweep-step-');
    fs.mkdirSync(path.join(dir, 'repo', 'website'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'bin', 'npx'), `#!/usr/bin/env bash\n${stubBody}\n`);
    fs.chmodSync(path.join(dir, 'bin', 'npx'), 0o755);
    const lock = path.join(dir, 'build.lock.d');
    if (holdLock) fs.mkdirSync(lock);
    const r = spawnSync('bash', ['-c', 'source "$1"; sweep_build_step "$2" "$3"', 'step', HELPER, path.join(dir, 'repo'), path.join(dir, 'build.log')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, SWEEP_BUILD_LOCK: lock },
    });
    assert.strictEqual(r.status, 0, r.stderr);
    return r.stdout;
  }
  const REFUSAL = 'echo "⨯ Another next build process is already running." >&2';

  it('CONTROL: a build that passes records nothing', () => {
    assert.strictEqual(step('echo "Compiled"; exit 0'), '');
  });
  it('a build that fails is failing, with its error line', () => {
    const f = step('echo "Type error: x is not assignable" >&2; exit 1');
    assert.match(f, /Website build failing \(exit 1\)/);
    assert.match(f, /Type error: x is not assignable/);
  });
  for (const [sig, n] of [['KILL', 9], ['TERM', 15], ['SEGV', 11]]) {
    it(`a build killed by SIG${sig} is failing and names the signal`, () => {
      const f = step(`echo "Compiling..."; kill -${sig} $$`);
      assert.match(f, /Website build failing/);
      assert.match(f, new RegExp(`killed by signal ${n}\\b`));
      assert.doesNotMatch(f, /NOT CHECKED/);
    });
  }
  it('a build that exits 137 by itself is failing', () => {
    assert.match(step('exit 137'), /Website build failing[\s\S]*signal 9/);
  });
  it('a build that exits 10 by itself is failing, never mistaken for "another build was running"', () => {
    const f = step('echo "boom" >&2; exit 10');
    assert.match(f, /Website build failing/);
    assert.doesNotMatch(f, /NOT CHECKED/);
  });
  it("Next's own refusal (it exits 1) is NOT CHECKED", () => {
    assert.match(step(`${REFUSAL}\nexit 1`), /Website build NOT CHECKED/);
  });
  it('a build that prints the refusal line and then crashes is failing, not NOT CHECKED', () => {
    const f = step(`${REFUSAL}\nkill -KILL $$`);
    assert.match(f, /Website build failing[\s\S]*signal 9/);
    assert.doesNotMatch(f, /NOT CHECKED/);
  });
  it('a lock held by another sweep is NOT CHECKED and starts no build', () => {
    const f = step('echo "Type error: this build must not run" >&2; exit 1', { holdLock: true });
    assert.match(f, /Website build NOT CHECKED/);
    assert.doesNotMatch(f, /failing|must not run/);
  });
});

// Review of 9303e751 (FAIL, F1): sweep.sh's use of the finding was only text-matched, so
// `>/dev/null` inside the $(...) or a `: ` in front of `findings+=` let a killed build pass the whole
// sweep. These run the real sweep.sh in a throwaway checkout: a stub `node` passes every other step,
// a stub `npx` is the build. Exit 2 is "something is red", exit 0 "all green".
describe('sweep.sh end to end — a build that does not pass never lets the sweep pass', () => {
  const { makeTempDir } = require('./helpers/tmp-dir');
  const SCRIPTS = path.join(__dirname, '..', '.claude', 'scripts');
  function sweep(buildStub, { holdLock = false } = {}) {
    const dir = makeTempDir('sweep-e2e-');
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, '.claude', 'scripts'), { recursive: true });
    for (const f of ['sweep.sh', 'sweep-verdict.sh', 'sweep-build.sh']) fs.copyFileSync(path.join(SCRIPTS, f), path.join(repo, '.claude', 'scripts', f));
    fs.mkdirSync(path.join(repo, 'website', 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.mkdirSync(path.join(dir, 'tmp'));
    const stub = (name, body) => { fs.writeFileSync(path.join(dir, 'bin', name), `#!/usr/bin/env bash\n${body}\n`); fs.chmodSync(path.join(dir, 'bin', name), 0o755); };
    stub('node', 'exit 0');
    stub('npx', buildStub);
    spawnSync('git', ['init', '-q'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'changed.txt'), 'a change, so the tree is not clean\n');
    const lock = path.join(dir, 'build.lock.d');
    if (holdLock) fs.mkdirSync(lock);
    return spawnSync('bash', [path.join(repo, '.claude', 'scripts', 'sweep.sh')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, SWEEP_BUILD_LOCK: lock, SWEEP_TMP_DIR: path.join(dir, 'tmp') },
    });
  }

  it('CONTROL: every step passing (the build exits 0) lets the sweep pass', () => {
    const r = sweep('exit 0');
    assert.strictEqual(r.status, 0, r.stderr);
  });
  for (const [what, stub, mark] of [
    ['killed by SIGKILL', 'kill -KILL $$', /killed by signal 9\b/],
    ['killed by SIGTERM', 'kill -TERM $$', /killed by signal 15\b/],
    ['failing with exit 1', 'echo "Type error: x" >&2; exit 1', /Type error: x/],
  ]) {
    it(`a build ${what} makes the sweep exit 2 with the finding`, () => {
      const r = sweep(stub);
      assert.strictEqual(r.status, 2, r.stderr);
      assert.match(r.stderr, /Website build failing/);
      assert.match(r.stderr, mark);
    });
  }
  it('a lock held by another sweep makes the sweep exit 2 with NOT CHECKED, never a pass', () => {
    const r = sweep('exit 0', { holdLock: true });
    assert.strictEqual(r.status, 2, r.stderr);
    assert.match(r.stderr, /Website build NOT CHECKED/);
  });
});

