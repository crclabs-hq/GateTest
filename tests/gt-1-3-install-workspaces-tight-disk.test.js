'use strict';

// Control-pair regression tests for [GT-1.3] tight-disk workspace installer:
//   1. Roomy disk (INSTALL_WORKSPACES_TIGHT_DISK_MB=0) preserves .gatetest/npm-cache
//      and runs workspaces in parallel.
//   2. Tight disk (INSTALL_WORKSPACES_TIGHT_DISK_MB=999999999 against real df -Pm)
//      forces max_jobs=1 (zero overlap), purges workspace-local .gatetest/npm-cache
//      before the first workspace and after every workspace (success or failure).
//   3. Safety negative controls: never deletes NPM_CONFIG_CACHE outside $ROOT/.gatetest/,
//      never follows symlinks escaping .gatetest/, and never deletes .gatetest itself.
//   4. INSTALL_WORKSPACES_PRUNE_DIRS schedules pruned dirs first and removes their
//      node_modules after verified install BEFORE non-pruned workspaces start.
//   5. Invalid env config fails closed with exit code 2 before npm runs.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const INSTALL_SCRIPT = path.join(ROOT, 'scripts', 'install-workspaces.sh');
const HAVE_BASH = spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0;

function makeFixture(workspaces) {
  const root = makeTempDir('gt-tight-disk-');
  const binDir = path.join(root, '__fake_bin__');
  const activeDir = path.join(root, '__active__');
  const traceFile = path.join(root, '__trace.log');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(activeDir, { recursive: true });
  for (const ws of workspaces) {
    const dir = path.join(root, ws.rel);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: ws.name, version: '0.0.0', private: true }));
    if (ws.lockSize && ws.lockSize > 0) {
      fs.writeFileSync(path.join(dir, 'package-lock.json'), `${' '.repeat(ws.lockSize)}\n`);
    }
  }
  return { root, binDir, activeDir, traceFile };
}

function writeFakeNpm(binDir, extraBody = '') {
  const npmPath = path.join(binDir, 'npm');
  const script = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'ws="$(basename "$PWD")"',
    'marker="$ACTIVE_DIR/p-$$"',
    ': > "$marker"',
    'trap \'rm -f "$marker"\' EXIT',
    'cache_exists=0',
    'seed_exists=0',
    'if [ -n "${NPM_CONFIG_CACHE:-}" ] && [ -d "$NPM_CONFIG_CACHE" ]; then cache_exists=1; fi',
    'if [ -n "${NPM_CONFIG_CACHE:-}" ] && [ -f "$NPM_CONFIG_CACHE/seed.txt" ]; then seed_exists=1; fi',
    'vscode_nm=0',
    'if [ -d "$FIXTURE_ROOT/vscode-extension/node_modules" ]; then vscode_nm=1; fi',
    'active_enter="$(ls -1 "$ACTIVE_DIR" | wc -l | tr -d "[:space:]")"',
    'printf "enter:%s:args=%s:active=%s:cache=%s:seed=%s:vscode_nm=%s\\n" "$ws" "$*" "$active_enter" "$cache_exists" "$seed_exists" "$vscode_nm" >> "$TRACE_FILE"',
    'if [ "${FAKE_SLEEP_S:-0}" != "0" ]; then sleep "$FAKE_SLEEP_S"; fi',
    'active_mid="$(ls -1 "$ACTIVE_DIR" | wc -l | tr -d "[:space:]")"',
    'printf "mid:%s:active=%s\\n" "$ws" "$active_mid" >> "$TRACE_FILE"',
    'mkdir -p "$PWD/node_modules"',
    'printf "%s\\n" "$ws" > "$PWD/node_modules/.installed"',
    'if [ -n "${NPM_CONFIG_CACHE:-}" ] && [ "${SKIP_CACHE_WRITE:-0}" != "1" ]; then',
    '  mkdir -p "$NPM_CONFIG_CACHE"',
    '  printf "%s\\n" "$ws" > "$NPM_CONFIG_CACHE/from-$ws.tgz"',
    'fi',
    extraBody,
  ].join('\n');
  fs.writeFileSync(npmPath, `${script}\n`);
  fs.chmodSync(npmPath, 0o755);
  return npmPath;
}

function runInstaller(fixture, envPatch) {
  return spawnSync('bash', [INSTALL_SCRIPT, fixture.root], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env,
      PATH: `${fixture.binDir}:${process.env.PATH}`,
      ACTIVE_DIR: fixture.activeDir,
      TRACE_FILE: fixture.traceFile,
      FIXTURE_ROOT: fixture.root,
      INSTALL_WORKSPACES_MAX_ATTEMPTS: '1',
      ...envPatch,
    },
  });
}

function maxActiveFromTrace(trace) {
  const counts = [...trace.matchAll(/active=(\d+)/g)].map((m) => Number(m[1]));
  return counts.length ? Math.max(...counts) : 0;
}

describe('scripts/install-workspaces.sh — GT-1.3 tight-disk, cache safety, and prune controls', { skip: !HAVE_BASH && 'bash not available' }, () => {
  it('CONTROL 1 (roomy disk): preserves .gatetest/npm-cache and allows parallel installs when tight-disk disabled', () => {
    const fixture = makeFixture([
      { rel: 'alpha', name: 'alpha', lockSize: 300 },
      { rel: 'beta', name: 'beta', lockSize: 100 },
    ]);
    writeFakeNpm(fixture.binDir);
    const cacheDir = path.join(fixture.root, '.gatetest', 'npm-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'seed.txt'), 'warm-cache\n');

    const res = runInstaller(fixture, {
      NPM_CONFIG_CACHE: cacheDir,
      INSTALL_WORKSPACES_JOBS: '2',
      INSTALL_WORKSPACES_TIGHT_DISK_MB: '0',
      FAKE_SLEEP_S: '0.5',
    });
    const out = `${res.stdout}${res.stderr}`;
    assert.equal(res.status, 0, out);
    assert.match(out, /installed=2 failed=0/);
    assert.doesNotMatch(out, /tight-disk mode enabled/);

    const trace = fs.readFileSync(fixture.traceFile, 'utf8');
    assert.ok(maxActiveFromTrace(trace) >= 2, `expected parallel overlap >= 2, trace:\n${trace}`);
    assert.equal(fs.existsSync(path.join(cacheDir, 'seed.txt')), true, 'roomy disk must preserve pre-seeded cache');
    assert.equal(fs.existsSync(path.join(cacheDir, 'from-alpha.tgz')), true);
    assert.equal(fs.existsSync(path.join(cacheDir, 'from-beta.tgz')), true);
  });

  it('CONTROL 2 (tight disk): forces max_jobs=1 (zero overlap) and purges .gatetest/npm-cache before and after every workspace', () => {
    const fixture = makeFixture([
      { rel: 'website', name: 'website', lockSize: 5000 },
      { rel: 'mcp', name: 'mcp', lockSize: 500 },
      { rel: 'broken', name: 'broken', lockSize: 100 },
    ]);
    writeFakeNpm(fixture.binDir, 'if [ "$ws" = "broken" ]; then echo "simulated-fail" >&2; exit 17; fi');
    const cacheDir = path.join(fixture.root, '.gatetest', 'npm-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'seed.txt'), 'restored-650mb-cache\n');

    const res = runInstaller(fixture, {
      NPM_CONFIG_CACHE: cacheDir,
      INSTALL_WORKSPACES_JOBS: '4',
      INSTALL_WORKSPACES_TIGHT_DISK_MB: '999999999',
      FAKE_SLEEP_S: '0.2',
    });
    const out = `${res.stdout}${res.stderr}`;
    assert.equal(res.status, 1, `broken workspace should fail closed, out:\n${out}`);
    assert.match(out, /tight-disk mode enabled.*forcing max_jobs=1 \(was 4\)/);
    assert.match(out, /tight-disk mode: reclaimed .*pre-install; free disk: \d+MB -> \d+MB/);
    assert.match(out, /installed=2 failed=1/);

    const trace = fs.readFileSync(fixture.traceFile, 'utf8');
    assert.equal(maxActiveFromTrace(trace), 1, `tight-disk must forbid parallel overlap, trace:\n${trace}`);
    const enterLines = trace.trim().split('\n').filter((l) => l.startsWith('enter:'));
    assert.equal(enterLines.length, 3, trace);
    for (const line of enterLines) {
      assert.match(line, /cache=0:seed=0/, `workspace must start with reclaimed cache, got: ${line}`);
    }
    assert.equal(fs.existsSync(cacheDir), false, 'cache must also be reclaimed after failing workspace');
  });

  it('CONTROL 3 (safety negative controls): never deletes external NPM_CONFIG_CACHE, escaping symlinks, or .gatetest root', () => {
    const externalDir = makeTempDir('gt-ext-cache-');
    const externalSentinel = path.join(externalDir, 'keep-me.txt');
    fs.writeFileSync(externalSentinel, 'do-not-delete\n');

    // 3a: External path completely outside $ROOT/.gatetest/
    const f1 = makeFixture([{ rel: 'app', name: 'app', lockSize: 50 }]);
    writeFakeNpm(f1.binDir);
    const r1 = runInstaller(f1, {
      NPM_CONFIG_CACHE: externalDir,
      INSTALL_WORKSPACES_TIGHT_DISK_MB: '999999999',
      SKIP_CACHE_WRITE: '1',
    });
    assert.equal(r1.status, 0, `${r1.stdout}${r1.stderr}`);
    assert.match(r1.stdout, /leaving NPM_CONFIG_CACHE=.*untouched/);
    assert.equal(fs.existsSync(externalSentinel), true, 'external cache must NEVER be deleted');

    // 3b: Symlink inside $ROOT/.gatetest/ pointing outside .gatetest/
    const f2 = makeFixture([{ rel: 'app', name: 'app', lockSize: 50 }]);
    writeFakeNpm(f2.binDir);
    const gtDir2 = path.join(f2.root, '.gatetest');
    fs.mkdirSync(gtDir2, { recursive: true });
    const symlinkCache = path.join(gtDir2, 'npm-cache');
    fs.symlinkSync(externalDir, symlinkCache);
    const r2 = runInstaller(f2, {
      NPM_CONFIG_CACHE: `${symlinkCache}/`,
      INSTALL_WORKSPACES_TIGHT_DISK_MB: '999999999',
      SKIP_CACHE_WRITE: '1',
    });
    assert.equal(r2.status, 0, `${r2.stdout}${r2.stderr}`);
    assert.equal(fs.lstatSync(symlinkCache).isSymbolicLink(), true, 'symlink cache must NOT be deleted');
    assert.equal(fs.existsSync(externalSentinel), true, 'symlink target outside .gatetest/ must NEVER be deleted');

    // 3c: Nested path traversing a symlink inside .gatetest/ that escapes outside
    const externalSub = path.join(externalDir, 'nested');
    fs.mkdirSync(externalSub, { recursive: true });
    const nestedSentinel = path.join(externalSub, 'keep-nested.txt');
    fs.writeFileSync(nestedSentinel, 'safe\n');
    const r3 = runInstaller(f2, {
      NPM_CONFIG_CACHE: path.join(symlinkCache, 'nested'),
      INSTALL_WORKSPACES_TIGHT_DISK_MB: '999999999',
      SKIP_CACHE_WRITE: '1',
    });
    assert.equal(r3.status, 0, `${r3.stdout}${r3.stderr}`);
    assert.equal(fs.existsSync(nestedSentinel), true, 'nested dir through escaping symlink must NEVER be deleted');

    // 3d: NPM_CONFIG_CACHE pointing directly to $ROOT/.gatetest itself
    const siblingKeep = path.join(gtDir2, 'other-state.json');
    fs.writeFileSync(siblingKeep, '{}\n');
    const r4 = runInstaller(f2, {
      NPM_CONFIG_CACHE: gtDir2,
      INSTALL_WORKSPACES_TIGHT_DISK_MB: '999999999',
      SKIP_CACHE_WRITE: '1',
    });
    assert.equal(r4.status, 0, `${r4.stdout}${r4.stderr}`);
    assert.equal(fs.existsSync(siblingKeep), true, '.gatetest root itself must NEVER be deleted');
  });

  it('CONTROL 4 (prune dirs & explicit clean-cache): prunes vscode-extension before website starts, preserves website/node_modules', () => {
    const fixture = makeFixture([
      { rel: 'website', name: 'website', lockSize: 9000 },
      { rel: 'vscode-extension', name: 'vscode-extension', lockSize: 100 },
      { rel: 'packages/mcp', name: 'mcp', lockSize: 200 },
    ]);
    writeFakeNpm(fixture.binDir);

    const res = runInstaller(fixture, {
      INSTALL_WORKSPACES_JOBS: '4',
      INSTALL_WORKSPACES_TIGHT_DISK_MB: '0',
      INSTALL_WORKSPACES_PRUNE_DIRS: 'vscode-extension',
    });
    const out = `${res.stdout}${res.stderr}`;
    assert.equal(res.status, 0, out);
    assert.match(out, /installed=3 failed=0/);
    assert.match(out, /pruned '.*vscode-extension\/node_modules' after verified install/);

    const enterLines = fs.readFileSync(fixture.traceFile, 'utf8').trim().split('\n').filter((l) => l.startsWith('enter:'));
    assert.equal(enterLines.length, 3);
    assert.match(enterLines[0], /^enter:vscode-extension:args=ci:/, `vscode-extension must run first with npm ci, got: ${enterLines[0]}`);
    const websiteLine = enterLines.find((l) => l.startsWith('enter:website:'));
    assert.ok(websiteLine, 'website must have been installed');
    assert.match(websiteLine, /vscode_nm=0/, `vscode-extension/node_modules must be gone before website starts, got: ${websiteLine}`);
    assert.equal(fs.existsSync(path.join(fixture.root, 'vscode-extension', 'node_modules')), false);
    assert.equal(fs.existsSync(path.join(fixture.root, 'website', 'node_modules', '.installed')), true);

    // Explicit INSTALL_WORKSPACES_CLEAN_CACHE=1 on roomy disk cleans cache after each workspace.
    const fClean = makeFixture([
      { rel: 'ws-a', name: 'ws-a', lockSize: 300 },
      { rel: 'ws-b', name: 'ws-b', lockSize: 100 },
    ]);
    writeFakeNpm(fClean.binDir);
    const cleanCache = path.join(fClean.root, '.gatetest', 'npm-cache');
    fs.mkdirSync(cleanCache, { recursive: true });
    fs.writeFileSync(path.join(cleanCache, 'seed.txt'), 'warm\n');
    const rClean = runInstaller(fClean, {
      NPM_CONFIG_CACHE: cleanCache,
      INSTALL_WORKSPACES_TIGHT_DISK_MB: '0',
      INSTALL_WORKSPACES_CLEAN_CACHE: '1',
      INSTALL_WORKSPACES_JOBS: '2',
    });
    assert.equal(rClean.status, 0, `${rClean.stdout}${rClean.stderr}`);
    const cleanEnters = fs.readFileSync(fClean.traceFile, 'utf8').trim().split('\n').filter((l) => l.startsWith('enter:'));
    assert.match(cleanEnters[0], /cache=1:seed=1/, 'roomy clean-cache keeps warm cache for first workspace');
    assert.match(cleanEnters[1], /cache=0:seed=0/, 'roomy clean-cache reclaims cache before second workspace');
    assert.equal(fs.existsSync(cleanCache), false, 'cache must be reclaimed after final workspace');
  });

  it('CONTROL 5 (fail-closed config): invalid tight-disk, clean-cache, and unsafe prune-dirs exit 2 without invoking npm', () => {
    const fixture = makeFixture([{ rel: 'pkg', name: 'pkg', lockSize: 10 }]);
    writeFakeNpm(fixture.binDir);

    const invalidCases = [
      { INSTALL_WORKSPACES_TIGHT_DISK_MB: '-1' },
      { INSTALL_WORKSPACES_TIGHT_DISK_MB: 'abc' },
      { INSTALL_WORKSPACES_TIGHT_DISK_MB: '01' },
      { INSTALL_WORKSPACES_TIGHT_DISK_MB: '12.5' },
      { INSTALL_WORKSPACES_CLEAN_CACHE: '2' },
      { INSTALL_WORKSPACES_CLEAN_CACHE: 'true' },
      { INSTALL_WORKSPACES_CLEAN_CACHE: '-1' },
      { INSTALL_WORKSPACES_PRUNE_DIRS: '../escape' },
      { INSTALL_WORKSPACES_PRUNE_DIRS: '/etc' },
      { INSTALL_WORKSPACES_PRUNE_DIRS: 'foo/../bar' },
      { INSTALL_WORKSPACES_PRUNE_DIRS: '.' },
      { INSTALL_WORKSPACES_PRUNE_DIRS: '..' },
      { INSTALL_WORKSPACES_PRUNE_DIRS: 'a,,b' },
      { INSTALL_WORKSPACES_PRUNE_DIRS: ':vscode-extension' },
      { INSTALL_WORKSPACES_PRUNE_DIRS: 'vscode-extension:' },
    ];

    for (const envPatch of invalidCases) {
      const res = runInstaller(fixture, envPatch);
      assert.equal(res.status, 2, `expected exit 2 for ${JSON.stringify(envPatch)}, got ${res.status}\nstderr=${res.stderr}`);
      assert.match(res.stderr, /install-workspaces: invalid /, `expected clear stderr for ${JSON.stringify(envPatch)}`);
      assert.equal(fs.existsSync(fixture.traceFile), false, `npm must never run for invalid ${JSON.stringify(envPatch)}`);
    }
  });
});

function loadWorkflowYaml(text) {
  return require('js-yaml').load(text);
}

/** Check GT-1.3 phase 2D install-prune wiring in the merge-gate workflow. */
function ciInstallPruneProblems(ymlText) {
  const problems = [];
  let wf;
  try {
    wf = loadWorkflowYaml(ymlText);
  } catch (err) {
    return [`workflow YAML failed to parse: ${err.message}`];
  }
  const steps = Object.values((wf && wf.jobs) || {}).flatMap((j) => (j && j.steps) || []);
  const installStep = steps.find((s) => s && s.name === 'Install all workspaces');
  if (!installStep) return ['missing Install all workspaces step'];

  const stepEnv = (installStep.env && typeof installStep.env === 'object') ? installStep.env : {};
  if (String(stepEnv.INSTALL_WORKSPACES_CLEAN_CACHE ?? '').trim() === '1') {
    problems.push('Install all workspaces must not unconditionally set INSTALL_WORKSPACES_CLEAN_CACHE=1 in step env');
  }

  const runCode = String(installStep.run || '').replace(/^\s*#.*$/gm, '');
  if (/(?:^|[\s;&(])(?:export\s+)?INSTALL_WORKSPACES_CLEAN_CACHE=(?:"1"|'1'|1)(?=$|[\s;&)\\])/.test(runCode)) {
    problems.push('Install all workspaces must not force INSTALL_WORKSPACES_CLEAN_CACHE=1 unconditionally');
  }

  // Join backslash-continued lines into logical commands so prefix env vars stay bound to their command.
  const logicalCmds = runCode.replace(/\\\r?\n/g, ' ').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const installIdx = logicalCmds.findIndex((cmd) => /\bbash\s+scripts\/install-workspaces\.sh\b/.test(cmd));
  if (installIdx < 0) {
    problems.push('Install all workspaces must invoke bash scripts/install-workspaces.sh');
    return problems;
  }

  const installCmd = logicalCmds[installIdx];
  const beforeScript = installCmd.slice(0, installCmd.indexOf('scripts/install-workspaces.sh'));
  const prefixMatch = /\bINSTALL_WORKSPACES_PRUNE_DIRS=(?:"([^"]*)"|'([^']*)'|([^\s;&|]+))/.exec(beforeScript);
  const exportedBefore = logicalCmds.slice(0, installIdx)
    .map((cmd) => /\bexport\s+INSTALL_WORKSPACES_PRUNE_DIRS=(?:"([^"]*)"|'([^']*)'|([^\s;&|]+))/.exec(cmd))
    .filter(Boolean)
    .pop();
  const rawPrune = (prefixMatch && (prefixMatch[1] ?? prefixMatch[2] ?? prefixMatch[3]))
    ?? (exportedBefore && (exportedBefore[1] ?? exportedBefore[2] ?? exportedBefore[3]))
    ?? (stepEnv.INSTALL_WORKSPACES_PRUNE_DIRS != null ? String(stepEnv.INSTALL_WORKSPACES_PRUNE_DIRS) : null);

  if (rawPrune == null) {
    problems.push('Install all workspaces must pass INSTALL_WORKSPACES_PRUNE_DIRS="vscode-extension" to scripts/install-workspaces.sh');
  } else {
    const dirs = rawPrune.split(/[:,]/).map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
    if (!dirs.includes('vscode-extension')) {
      problems.push(`INSTALL_WORKSPACES_PRUNE_DIRS must include vscode-extension (got ${JSON.stringify(rawPrune)})`);
    }
  }
  return problems;
}

describe('merge-gate workflow — GT-1.3 phase 2D INSTALL_WORKSPACES_PRUNE_DIRS wiring', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const requiredChecks = require('../scripts/ops/required-checks');
  const mergeGate = Object.values(requiredChecks).find((v) => v && typeof v === 'object' && v.workflow);
  const ciRaw = fs.readFileSync(path.join(ROOT, mergeGate.workflow), 'utf8');

  it('POSITIVE CONTROL: ci.yml passes INSTALL_WORKSPACES_PRUNE_DIRS="vscode-extension" and leaves INSTALL_WORKSPACES_CLEAN_CACHE unset', () => {
    assert.deepEqual(ciInstallPruneProblems(ciRaw), []);
  });

  it('NEGATIVE CONTROLS: catches missing/wrong/late prune dir and unconditional INSTALL_WORKSPACES_CLEAN_CACHE=1', () => {
    const pruneLineRe = /^\s*INSTALL_WORKSPACES_PRUNE_DIRS="vscode-extension"\s*\\\r?\n/m;
    const withoutPrune = ciRaw.replace(pruneLineRe, '');
    assert.notEqual(withoutPrune, ciRaw, 'INSTALL_WORKSPACES_PRUNE_DIRS anchor must exist in ci.yml');
    assert.ok(ciInstallPruneProblems(withoutPrune).some((p) => /INSTALL_WORKSPACES_PRUNE_DIRS="vscode-extension"/.test(p)));

    const wrongPrune = ciRaw.replace('INSTALL_WORKSPACES_PRUNE_DIRS="vscode-extension"', 'INSTALL_WORKSPACES_PRUNE_DIRS="other-dir"');
    assert.notEqual(wrongPrune, ciRaw);
    assert.ok(ciInstallPruneProblems(wrongPrune).some((p) => /must include vscode-extension/.test(p)));

    const latePrune = withoutPrune.replace(
      '          bash scripts/install-workspaces.sh\n',
      '          bash scripts/install-workspaces.sh\n          INSTALL_WORKSPACES_PRUNE_DIRS="vscode-extension"\n',
    );
    assert.notEqual(latePrune, withoutPrune);
    assert.ok(ciInstallPruneProblems(latePrune).some((p) => /INSTALL_WORKSPACES_PRUNE_DIRS="vscode-extension"/.test(p)));

    const forcedCleanInline = ciRaw.replace(
      '          bash scripts/install-workspaces.sh\n',
      '          INSTALL_WORKSPACES_CLEAN_CACHE=1 \\\n          bash scripts/install-workspaces.sh\n',
    );
    assert.ok(ciInstallPruneProblems(forcedCleanInline).some((p) => /INSTALL_WORKSPACES_CLEAN_CACHE=1/.test(p)));

    const forcedCleanEnv = ciRaw.replace(
      '      - name: Install all workspaces\n        run: |',
      '      - name: Install all workspaces\n        env:\n          INSTALL_WORKSPACES_CLEAN_CACHE: "1"\n        run: |',
    );
    assert.notEqual(forcedCleanEnv, ciRaw);
    assert.ok(ciInstallPruneProblems(forcedCleanEnv).some((p) => /INSTALL_WORKSPACES_CLEAN_CACHE=1/.test(p)));
  });

  it('END-TO-END: exact ci.yml install command prunes vscode-extension before website and preserves roomy npm cache', () => {
    const wf = loadWorkflowYaml(ciRaw);
    const steps = Object.values(wf.jobs).flatMap((j) => j.steps || []);
    const installStep = steps.find((s) => s && s.name === 'Install all workspaces');
    const logicalCmds = String(installStep.run || '').replace(/^\s*#.*$/gm, '').replace(/\\\r?\n/g, ' ').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const installCmd = logicalCmds.find((cmd) => /\bbash\s+scripts\/install-workspaces\.sh\b/.test(cmd));
    assert.ok(installCmd, 'ci.yml must contain bash scripts/install-workspaces.sh invocation');

    const fixture = makeFixture([
      { rel: 'website', name: 'website', lockSize: 9000 },
      { rel: 'vscode-extension', name: 'vscode-extension', lockSize: 100 },
      { rel: 'packages/mcp', name: 'mcp', lockSize: 200 },
    ]);
    writeFakeNpm(fixture.binDir);
    const cacheDir = path.join(fixture.root, '.gatetest', 'npm-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'seed.txt'), 'warm-cache\n');

    const cmdForFixture = installCmd.replace('bash scripts/install-workspaces.sh', `bash "${INSTALL_SCRIPT}" "$PWD"`);
    const res = spawnSync('bash', ['-c', `set -euo pipefail\n${cmdForFixture}\n`], {
      cwd: fixture.root,
      encoding: 'utf8',
      timeout: 30000,
      env: {
        ...process.env,
        PATH: `${fixture.binDir}:${process.env.PATH}`,
        ACTIVE_DIR: fixture.activeDir,
        TRACE_FILE: fixture.traceFile,
        FIXTURE_ROOT: fixture.root,
        INSTALL_WORKSPACES_TIGHT_DISK_MB: '0',
        INSTALL_WORKSPACES_MAX_ATTEMPTS: '1',
      },
    });
    const out = `${res.stdout}${res.stderr}`;
    assert.equal(res.status, 0, out);
    assert.match(out, /installed=3 failed=0/);
    const enterLines = fs.readFileSync(fixture.traceFile, 'utf8').trim().split('\n').filter((l) => l.startsWith('enter:'));
    assert.match(enterLines[0], /^enter:vscode-extension:args=ci:/, `expected vscode-extension first, got: ${enterLines[0]}`);
    const websiteLine = enterLines.find((l) => l.startsWith('enter:website:'));
    assert.match(websiteLine, /vscode_nm=0/, `vscode-extension/node_modules must be pruned before website starts, got: ${websiteLine}`);
    assert.equal(fs.existsSync(path.join(fixture.root, 'vscode-extension', 'node_modules')), false);
    assert.equal(fs.existsSync(path.join(fixture.root, 'website', 'node_modules', '.installed')), true);
    assert.equal(fs.existsSync(path.join(cacheDir, 'seed.txt')), true, 'roomy ci.yml install must preserve warm .gatetest/npm-cache');
  });
});
