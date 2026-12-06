'use strict';

// Control pairs for [GT-F.295] (KI 236): scripts/ops/playwright-chromium.sh
// bounds `npx playwright install chromium` with a timeout and prints
// `NOT CHECKED` on expiry, while a fast installer completes normally.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ops', 'playwright-chromium.sh');
const HAVE_BASH = spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0;

function runInstallWithFakeNpx(npxBody, extraEnv = {}) {
  const dir = makeTempDir('gt-f295-pw-');
  const binDir = path.join(dir, 'bin');
  const pwDir = path.join(dir, 'pw');
  fs.mkdirSync(binDir);
  fs.mkdirSync(pwDir);
  const npxPath = path.join(binDir, 'npx');
  fs.writeFileSync(npxPath, `#!/usr/bin/env bash\nset -euo pipefail\n${npxBody}\n`);
  fs.chmodSync(npxPath, 0o755);

  const res = spawnSync('bash', [SCRIPT, 'install'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 15000,
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      PLAYWRIGHT_BROWSERS_PATH: pwDir,
      TEST_MARKER_DIR: dir,
      ...extraEnv,
    },
  });
  return { res, dir, pwDir };
}

describe('[GT-F.295] playwright-chromium.sh install timeout (control pairs)', { skip: !HAVE_BASH && 'bash not available' }, () => {
  it('POSITIVE CONTROL: a stalled fake installer ends at the bound and prints NOT CHECKED', () => {
    const { res, dir } = runInstallWithFakeNpx([
      'printf "%s\\n" "$*" > "$TEST_MARKER_DIR/argv"',
      'printf "started\\n" > "$TEST_MARKER_DIR/started"',
      'sleep 60',
      'printf "finished\\n" > "$TEST_MARKER_DIR/finished"',
    ].join('\n'), { PLAYWRIGHT_INSTALL_TIMEOUT: '1' });

    assert.equal(res.status, 124, `expected timeout exit 124, got ${res.status}\nstdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(res.signal, null, 'must be cut by the script timeout, not the outer test harness');
    assert.match(res.stderr, /NOT CHECKED:.*timed out after 1s/i);
    assert.equal(fs.existsSync(path.join(dir, 'started')), true, 'fake installer must have started');
    assert.equal(fs.existsSync(path.join(dir, 'finished')), false, 'stalled installer must be terminated before finishing');
    assert.equal(fs.readFileSync(path.join(dir, 'argv'), 'utf8').trim(), 'playwright install chromium --only-shell');
  });

  it('NEGATIVE CONTROL: a fast fake installer is not cut and exits 0', () => {
    const { res, dir, pwDir } = runInstallWithFakeNpx([
      'printf "%s\\n" "$*" > "$TEST_MARKER_DIR/argv"',
      'mkdir -p "$PLAYWRIGHT_BROWSERS_PATH/chromium-fake"',
      'printf "ok\\n" > "$TEST_MARKER_DIR/finished"',
    ].join('\n'), { PLAYWRIGHT_INSTALL_TIMEOUT: '10' });

    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nstdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(fs.existsSync(path.join(dir, 'finished')), true);
    assert.equal(fs.existsSync(path.join(pwDir, 'chromium-fake')), true);
    assert.equal(fs.readFileSync(path.join(dir, 'argv'), 'utf8').trim(), 'playwright install chromium --only-shell');
    assert.doesNotMatch(res.stderr, /NOT CHECKED|timed out/i);
  });

  it('FAIL-CLOSED: a non-timeout installer failure exits 1 without misreporting a timeout', () => {
    const { res } = runInstallWithFakeNpx('exit 7', { PLAYWRIGHT_INSTALL_TIMEOUT: '10' });
    assert.equal(res.status, 1, `expected exit 1, got ${res.status}\nstderr=${res.stderr}`);
    assert.match(res.stderr, /npx playwright install chromium --only-shell failed/);
    assert.doesNotMatch(res.stderr, /timed out/i);
  });

  it('FAIL-CLOSED: invalid PLAYWRIGHT_INSTALL_TIMEOUT values are refused with exit 2 and NOT CHECKED', () => {
    for (const bad of ['0', '-5', 'abc', '1.5']) {
      const { res, dir } = runInstallWithFakeNpx('touch "$TEST_MARKER_DIR/ran"', { PLAYWRIGHT_INSTALL_TIMEOUT: bad });
      assert.equal(res.status, 2, `bad=${bad} should fail closed with exit 2, got ${res.status}`);
      assert.match(res.stderr, /NOT CHECKED:.*invalid PLAYWRIGHT_INSTALL_TIMEOUT/);
      assert.equal(fs.existsSync(path.join(dir, 'ran')), false, `bad=${bad} must not execute npx`);
    }
  });
});
