'use strict';

// The sweep's website build step (.claude/scripts/sweep-build.sh). Measured
// 2026-11-15: macOS has no flock, so overlapping Stop-hook sweeps ran
// `next build` at once; the loser printed "Another next build process is
// already running", and the sweep reported the winner's progress lines as
// "Website build failing" while that build completed. These tests run the
// real script with a stub `npx` first on PATH; each stub decides what the
// "build" prints and how it exits.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const SCRIPT = path.join(__dirname, '..', '.claude', 'scripts', 'sweep-build.sh');

function setup(stubBody) {
  const dir = makeTempDir('sweep-build-');
  fs.mkdirSync(path.join(dir, 'repo', 'website'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'bin'));
  const npx = path.join(dir, 'bin', 'npx');
  fs.writeFileSync(npx, `#!/usr/bin/env bash\n${stubBody}\n`);
  fs.chmodSync(npx, 0o755);
  return {
    dir,
    lock: path.join(dir, 'build.lock.d'),
    log: path.join(dir, 'build.log'),
  };
}

function run(t, extraEnv = {}) {
  return spawnSync('bash', [SCRIPT, path.join(t.dir, 'repo'), t.log], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${path.join(t.dir, 'bin')}:${process.env.PATH}`,
      SWEEP_BUILD_LOCK: t.lock,
      ...extraEnv,
    },
  });
}

describe('sweep build step — a concurrent build is a skip, a real failure is reported', () => {
  it('POSITIVE: a real build error exits 1 and prints the error line', () => {
    const t = setup('echo "Compiling..."; echo "Type error: x is not assignable" >&2; exit 1');
    const r = run(t);
    assert.strictEqual(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /Type error: x is not assignable/);
    assert.ok(!fs.existsSync(t.lock), 'the lock is released after a failed build');
  });

  it('NEGATIVE: Next refusing because another build is running exits 10 (skip), not 1', () => {
    const t = setup([
      'echo "▲ Next.js 16.4.1 (Turbopack)"',
      'echo "⨯ Another next build process is already running." >&2',
      'echo "  Suggestion: Wait for the build to complete." >&2',
      'exit 1',
    ].join('\n'));
    const r = run(t);
    assert.strictEqual(r.status, 10, r.stdout + r.stderr);
    assert.strictEqual(r.stdout, '');
  });

  it('NEGATIVE: a lock held by a running sweep exits 10 and does not start a second build', () => {
    const t = setup('echo started > "$(dirname "$0")/../started"; exit 0');
    fs.mkdirSync(t.lock);
    const r = run(t);
    assert.strictEqual(r.status, 10);
    assert.ok(!fs.existsSync(path.join(t.dir, 'started')), 'no build ran while the lock was held');
    assert.ok(fs.existsSync(t.lock), 'another sweep\'s lock is left alone');
    fs.rmdirSync(t.lock);
  });

  it('a passing build exits 0 and releases the lock', () => {
    const t = setup('echo "✓ Generating static pages (313/313)"; exit 0');
    const r = run(t);
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(!fs.existsSync(t.lock));
  });

  it('POSITIVE: an unusable lock path (a file in the way) still builds and reports a real failure', () => {
    const t = setup('echo "Type error: y" >&2; exit 1');
    fs.writeFileSync(t.lock, 'not a directory');
    const r = run(t);
    assert.strictEqual(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /Type error: y/);
    assert.strictEqual(fs.readFileSync(t.lock, 'utf8'), 'not a directory', 'the file in the way is left alone');
  });

  it('a failed build that prints nothing is still reported, with its exit code', () => {
    const t = setup('exit 3');
    const r = run(t);
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, /next build exited 3 with no output/);
  });

  it('a lock left by a killed sweep is reclaimed once it is older than the stale limit', () => {
    const t = setup('exit 0');
    fs.mkdirSync(t.lock);
    const old = new Date(Date.now() - 3600 * 1000);
    fs.utimesSync(t.lock, old, old);
    const r = run(t, { SWEEP_BUILD_LOCK_STALE_S: '60' });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(!fs.existsSync(t.lock));
  });

  // CI run 1787 (Linux, 2026-11-15): GNU `stat -f` is the filesystem-status
  // mode, exits 0 and prints a text block, which broke the age arithmetic.
  // A stub `stat` reproduces GNU behaviour on any host.
  it('POSITIVE: with GNU stat (where -f prints filesystem text) a stale lock is still reclaimed', () => {
    const t = setup('exit 0');
    fs.writeFileSync(path.join(t.dir, 'bin', 'stat'), [
      '#!/usr/bin/env bash',
      'if [ "$1" = "-f" ]; then echo "  File: \\"$3\\""; echo "    ID: 55cc Namelen: 255 Type: overlayfs"; exit 0; fi',
      'if [ "$1" = "-c" ]; then echo 1000; exit 0; fi',
      'exit 1',
    ].join('\n') + '\n');
    fs.chmodSync(path.join(t.dir, 'bin', 'stat'), 0o755);
    fs.mkdirSync(t.lock);
    const r = run(t, { SWEEP_BUILD_LOCK_STALE_S: '60' });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stderr, /syntax error/);
    assert.ok(!fs.existsSync(t.lock));
  });

  it('NEGATIVE: a stat that gives no usable age leaves another sweep\'s lock alone (skip)', () => {
    const t = setup('echo started > "$(dirname "$0")/../started"; exit 0');
    fs.writeFileSync(path.join(t.dir, 'bin', 'stat'), '#!/usr/bin/env bash\necho "not a number"\nexit 0\n');
    fs.chmodSync(path.join(t.dir, 'bin', 'stat'), 0o755);
    fs.mkdirSync(t.lock);
    const r = run(t, { SWEEP_BUILD_LOCK_STALE_S: '60' });
    assert.strictEqual(r.status, 10, r.stdout + r.stderr);
    assert.ok(!fs.existsSync(path.join(t.dir, 'started')));
    assert.ok(fs.existsSync(t.lock));
    fs.rmdirSync(t.lock);
  });

  // Review of 9303e751 (F2): a log that cannot be written kept an old refusal line, so the step said
  // NOT CHECKED for a build that never ran.
  it('POSITIVE: a build log that cannot be written fails the step, even holding an old refusal line', () => {
    const t = setup('exit 0');
    fs.writeFileSync(t.log, '⨯ Another next build process is already running.\n');
    fs.chmodSync(t.log, 0o444);
    const r = run(t);
    assert.strictEqual(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /cannot write the build log/);
  });
});

