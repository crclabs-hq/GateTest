'use strict';

// Control-pair regression tests for CI setup-speed optimizations:
//   1. scripts/install-workspaces.sh runs independent workspaces concurrently
//      (LPT order by lockfile size), captures grouped logs, and fails closed
//      whenever ANY workspace exits non-zero or config env vars are invalid.
//   2. scripts/ops/playwright-chromium.sh installs headless-shell only
//      (`--only-shell`), keys cache on `chromium-headless-shell`, and probes
//      headless launch cleanly.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const INSTALL_SCRIPT = path.join(ROOT, 'scripts', 'install-workspaces.sh');
const CHROMIUM_SCRIPT = path.join(ROOT, 'scripts', 'ops', 'playwright-chromium.sh');
const HAVE_BASH = spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0;

function makeFakeWorkspaceTree(workspaces) {
  const root = makeTempDir('gt-setup-ws-');
  const binDir = path.join(root, '__fake_bin__');
  const traceFile = path.join(root, '__trace.log');
  fs.mkdirSync(binDir, { recursive: true });
  for (const ws of workspaces) {
    const dir = path.join(root, ws.rel);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: ws.name, version: '0.0.0', private: true }));
    if (ws.lockSize && ws.lockSize > 0) {
      fs.writeFileSync(path.join(dir, 'package-lock.json'), `${' '.repeat(ws.lockSize)}\n`);
    }
  }
  return { root, binDir, traceFile };
}

function writeFakeNpm(binDir, body) {
  const npmPath = path.join(binDir, 'npm');
  fs.writeFileSync(npmPath, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
  fs.chmodSync(npmPath, 0o755);
  return npmPath;
}

describe('scripts/install-workspaces.sh — parallel LPT install & fail-closed contracts', { skip: !HAVE_BASH && 'bash not available' }, () => {
  it('POSITIVE CONTROL: runs independent workspaces in parallel and schedules largest lockfile first (LPT)', () => {
    const { root, binDir, traceFile } = makeFakeWorkspaceTree([
      { rel: 'alpha', name: 'alpha', lockSize: 10 },
      { rel: 'beta', name: 'beta', lockSize: 0 },
      { rel: 'gamma', name: 'gamma', lockSize: 50 },
      { rel: 'website', name: 'website', lockSize: 4000 },
    ]);

    writeFakeNpm(binDir, [
      'ws="$(basename "$PWD")"',
      'printf "start:%s:%s\\n" "$ws" "$*" >> "$TRACE_FILE"',
      'sleep 1.2',
      'echo "fake-npm-ok:$ws"',
    ].join('\n'));

    const t0 = Date.now();
    const res = spawnSync('bash', [INSTALL_SCRIPT, root], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30000,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        TRACE_FILE: traceFile,
        INSTALL_WORKSPACES_JOBS: '4',
        INSTALL_WORKSPACES_MAX_ATTEMPTS: '1',
      },
    });
    const elapsedMs = Date.now() - t0;
    const out = `${res.stdout}${res.stderr}`;

    assert.equal(res.status, 0, out);
    assert.ok(elapsedMs < 3500, `four 1.2s workspaces should complete in parallel (<3500ms), took ${elapsedMs}ms`);
    assert.match(out, /installed=4 failed=0/);
    assert.match(out, /fake-npm-ok:website/);
    assert.match(out, /fake-npm-ok:alpha/);

    // LPT order: website (largest lockfile) must be started before smaller ones.
    const startLines = out.split('\n').filter((line) => line.includes('install-workspaces: starting '));
    assert.equal(startLines.length, 4, `expected 4 start lines, got:\n${out}`);
    assert.match(startLines[0], /website/, `largest lockfile workspace must start first, got: ${startLines[0]}`);
    assert.match(startLines[1], /gamma/, `second-largest lockfile workspace must start second, got: ${startLines[1]}`);

    const trace = fs.readFileSync(traceFile, 'utf8');
    assert.match(trace, /^start:website:ci$/m);
    assert.match(trace, /^start:beta:install --no-audit --no-fund --no-package-lock$/m);
  });

  it('FAIL-CLOSED CONTROL: exits non-zero and prints failing workspace log when any parallel workspace fails', () => {
    const { root, binDir } = makeFakeWorkspaceTree([
      { rel: 'good-a', name: 'good-a', lockSize: 500 },
      { rel: 'broken-ws', name: 'broken-ws', lockSize: 200 },
      { rel: 'good-b', name: 'good-b', lockSize: 100 },
    ]);

    writeFakeNpm(binDir, [
      'ws="$(basename "$PWD")"',
      'if [ "$ws" = "broken-ws" ]; then',
      '  echo "EINTEGRITY simulated failure in broken-ws" >&2',
      '  exit 42',
      'fi',
      'echo "installed:$ws"',
    ].join('\n'));

    const res = spawnSync('bash', [INSTALL_SCRIPT, root], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30000,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        INSTALL_WORKSPACES_JOBS: '3',
        INSTALL_WORKSPACES_MAX_ATTEMPTS: '1',
      },
    });

    assert.equal(res.status, 1, `expected exit 1, got ${res.status}\nstdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.match(res.stdout, /installed=2 failed=1/);
    assert.match(res.stderr, /FAILED npm ci in '.*broken-ws'/);
    assert.match(res.stderr, /EINTEGRITY simulated failure in broken-ws/);
  });

  it('FAIL-CLOSED CONTROL: refuses invalid concurrency or attempt configuration with exit 2', () => {
    const { root, binDir, traceFile } = makeFakeWorkspaceTree([{ rel: 'pkg-a', name: 'pkg-a', lockSize: 10 }]);
    writeFakeNpm(binDir, 'echo ran >> "$TRACE_FILE"');

    for (const envPatch of [
      { INSTALL_WORKSPACES_JOBS: '0' },
      { INSTALL_WORKSPACES_JOBS: '-2' },
      { INSTALL_WORKSPACES_JOBS: 'abc' },
      { INSTALL_WORKSPACES_MAX_ATTEMPTS: '0' },
      { INSTALL_WORKSPACES_MAX_ATTEMPTS: 'two' },
    ]) {
      const res = spawnSync('bash', [INSTALL_SCRIPT, root], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 15000,
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, TRACE_FILE: traceFile, ...envPatch },
      });
      assert.equal(res.status, 2, `expected exit 2 for ${JSON.stringify(envPatch)}, got ${res.status}`);
      assert.equal(fs.existsSync(traceFile), false, `npm must not run for invalid env ${JSON.stringify(envPatch)}`);
    }
  });
});

describe('scripts/ops/playwright-chromium.sh — headless shell install contract', { skip: !HAVE_BASH && 'bash not available' }, () => {
  it('POSITIVE CONTROL: install invokes `playwright install chromium --only-shell` and never --with-deps', () => {
    const dir = makeTempDir('gt-pw-shell-');
    const binDir = path.join(dir, 'bin');
    const pwDir = path.join(dir, 'pw');
    fs.mkdirSync(binDir);
    fs.mkdirSync(pwDir);
    const npxPath = path.join(binDir, 'npx');
    fs.writeFileSync(npxPath, '#!/usr/bin/env bash\nset -euo pipefail\nprintf "%s\\n" "$*" > "$MARKER_ARGV"\nmkdir -p "$PLAYWRIGHT_BROWSERS_PATH/chromium_headless_shell-1223"\n');
    fs.chmodSync(npxPath, 0o755);

    const res = spawnSync('bash', [CHROMIUM_SCRIPT, 'install'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15000,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        PLAYWRIGHT_BROWSERS_PATH: pwDir,
        MARKER_ARGV: path.join(dir, 'argv'),
      },
    });

    assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
    const argv = fs.readFileSync(path.join(dir, 'argv'), 'utf8').trim();
    assert.equal(argv, 'playwright install chromium --only-shell');
    assert.doesNotMatch(argv, /--with-deps/);
  });

  it('NEGATIVE / REGRESSION CONTROL: source script pins chromium-headless-shell cache key and headless probe', () => {
    const src = fs.readFileSync(CHROMIUM_SCRIPT, 'utf8');
    const code = src.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
    assert.match(code, /npx playwright install chromium --only-shell\)/);
    assert.match(code, /x\.name==="chromium-headless-shell"/);
    assert.match(code, /pw-chromium-shell-%s-r%s-linux/);
    assert.match(code, /chromium\.launch\(\{\s*headless:\s*true\s*\}\)/);
    assert.doesNotMatch(code, /npx playwright install chromium\)/);
  });
});
