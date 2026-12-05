'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  resolveReportDir,
  resolveMemoryRoot,
  writableReportDir,
  fallbackArtifactRoot,
  ENV_REPORT_DIR,
} = require('../src/core/report-paths');

const ROOT = path.resolve(__dirname, '..');
const PACKAGER_SCRIPT = path.join(ROOT, 'scripts', 'package-sovereign-appliance.mjs');
const GATETEST_BIN = path.join(ROOT, 'bin', 'gatetest.js');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runNode(scriptPath, args, opts = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
    timeout: 60000,
    ...opts,
  });
}

describe('Sovereign Appliance Hardening — rule-standing.json, symlinked paths, and read-only rootfs', () => {
  it('bundles website/app/data/rule-standing.json via symlinked invocation & parent dir, loads offline, and rejects missing ledger', () => {
    const tmp = makeTempDir('gt-task3-pkg-');
    try {
      const realParent = path.join(tmp, 'real-parent');
      fs.mkdirSync(realParent, { recursive: true });
      const parentLink = path.join(tmp, 'parent-link');
      fs.symlinkSync(realParent, parentLink);
      const scriptLink = path.join(tmp, 'packager-link.mjs');
      fs.symlinkSync(PACKAGER_SCRIPT, scriptLink);

      const bundleViaLink = path.join(parentLink, 'bundle');
      const pkgRes = runNode(scriptLink, ['--out-dir', bundleViaLink, '--source-dir', ROOT, '--json'], { cwd: tmp });
      assert.strictEqual(pkgRes.status, 0, `symlinked packager failed:\n${pkgRes.stderr}\n${pkgRes.stdout}`);
      const pkgJson = JSON.parse(pkgRes.stdout);
      assert.strictEqual(pkgJson.ok, true);

      const manifest = JSON.parse(fs.readFileSync(path.join(bundleViaLink, 'release-manifest.json'), 'utf8'));
      assert.ok(
        manifest.files.some((f) => f.path === 'website/app/data/rule-standing.json'),
        'manifest must include website/app/data/rule-standing.json',
      );
      assert.ok(fs.existsSync(path.join(bundleViaLink, 'website', 'app', 'data', 'rule-standing.json')));

      // Offline loadLedger inside the extracted bundle succeeds (status: ok)
      const loadRes = spawnSync(
        process.execPath,
        ['-e', `const rs = require(${JSON.stringify(path.join(bundleViaLink, 'src', 'core', 'rule-standing.js'))}); console.log(JSON.stringify(rs.loadLedger()));`],
        { cwd: bundleViaLink, encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH || '', GATETEST_OFFLINE: '1' } },
      );
      assert.strictEqual(loadRes.status, 0, loadRes.stderr);
      const loaded = JSON.parse(loadRes.stdout);
      assert.strictEqual(loaded.status, 'ok');
      assert.ok(Array.isArray(loaded.ledger.rules) && loaded.ledger.rules.length > 0);

      // --inspect via symlinked parent and symlinked script passes with ruleStandingVerified
      const inspRes = runNode(scriptLink, ['--inspect', bundleViaLink, '--json'], { cwd: tmp });
      assert.strictEqual(inspRes.status, 0, `inspect failed:\n${inspRes.stderr}`);
      const inspJson = JSON.parse(inspRes.stdout);
      assert.strictEqual(inspJson.status, 'PASSED');
      assert.strictEqual(inspJson.smokeChecks.ruleStandingVerified, true);

      // Negative control: repo with src/core/rule-standing.js but missing ledger exits 2 NOT CHECKED
      const fakeRepo = path.join(tmp, 'missing-ledger-repo');
      for (const d of ['bin', 'benchmarks', 'src/core']) fs.mkdirSync(path.join(fakeRepo, ...d.split('/')), { recursive: true });
      fs.writeFileSync(path.join(fakeRepo, 'package.json'), JSON.stringify({ name: 'gatetest', version: '3.0.0' }));
      fs.writeFileSync(path.join(fakeRepo, 'benchmarks', 'sovereign-suite-benchmark.mjs'), 'export default {};\n');
      fs.writeFileSync(path.join(fakeRepo, 'bin', 'gatetest-sovereign.js'), '#!/usr/bin/env node\n', { mode: 0o755 });
      fs.writeFileSync(path.join(fakeRepo, 'src', 'core', 'rule-standing.js'), 'module.exports = {};\n');

      const missRes = runNode(PACKAGER_SCRIPT, ['--out-dir', path.join(tmp, 'miss-out'), '--source-dir', fakeRepo, '--json']);
      assert.strictEqual(missRes.status, 2, `expected exit 2 NOT CHECKED, got ${missRes.status}: ${missRes.stderr}`);
      assert.match(JSON.parse(missRes.stderr).reason, /website\/app\/data\/rule-standing\.json/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses direct symlink and dangling symlink --out-dir fail-closed (exit 1 BLOCKED)', () => {
    const tmp = makeTempDir('gt-task3-symlink-out-');
    try {
      const realDir = path.join(tmp, 'real-out');
      fs.mkdirSync(realDir);
      const directLink = path.join(tmp, 'direct-link');
      fs.symlinkSync(realDir, directLink);

      const resDirect = runNode(PACKAGER_SCRIPT, ['--out-dir', directLink, '--source-dir', ROOT, '--json']);
      assert.strictEqual(resDirect.status, 1, `expected exit 1 for direct symlink outDir, got ${resDirect.status}`);
      assert.strictEqual(JSON.parse(resDirect.stderr).status, 'BLOCKED');
      assert.match(JSON.parse(resDirect.stderr).reason, /cannot be a symlink/i);

      const danglingLink = path.join(tmp, 'dangling-link');
      fs.symlinkSync(path.join(tmp, 'does-not-exist-yet'), danglingLink);
      const resDangling = runNode(PACKAGER_SCRIPT, ['--out-dir', danglingLink, '--source-dir', ROOT, '--json']);
      assert.strictEqual(resDangling.status, 1, `expected exit 1 for dangling symlink outDir, got ${resDangling.status}`);
      assert.strictEqual(JSON.parse(resDangling.stderr).status, 'BLOCKED');
      assert.match(JSON.parse(resDangling.stderr).reason, /cannot be a symlink/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('falls back to TMPDIR when project/cwd is read-only, respects explicit GATETEST_REPORT_DIR, and fails loudly on unwritable explicit --report-dir', () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;
    const tmp = makeTempDir('gt-task3-ro-');
    const roDir = path.join(tmp, 'ro-project');
    const customTmp = path.join(tmp, 'custom-tmp');
    const roOutBase = path.join(tmp, 'ro-explicit-out');
    fs.mkdirSync(roDir, { recursive: true });
    fs.mkdirSync(customTmp, { recursive: true });
    fs.mkdirSync(roOutBase, { recursive: true });
    fs.writeFileSync(path.join(roDir, 'index.js'), "'use strict';\nconst x = 1;\nmodule.exports = { x };\n");
    fs.chmodSync(roDir, 0o555);
    fs.chmodSync(roOutBase, 0o555);
    const prevReportDir = process.env[ENV_REPORT_DIR];
    delete process.env[ENV_REPORT_DIR];
    try {
      // Unit check: resolveReportDir / resolveMemoryRoot redirect read-only project to fallback under tmpdir
      const expectedRoot = fallbackArtifactRoot(roDir);
      assert.strictEqual(resolveMemoryRoot(roDir), expectedRoot);
      assert.strictEqual(resolveReportDir(roDir), path.join(expectedRoot, 'reports'));
      assert.strictEqual(writableReportDir(roDir), path.join(expectedRoot, 'reports'));
      assert.ok(fs.existsSync(path.join(expectedRoot, 'reports')));

      // Explicit GATETEST_REPORT_DIR is honoured without redirection
      const explicitDir = path.join(customTmp, 'explicit-reports');
      process.env[ENV_REPORT_DIR] = explicitDir;
      assert.strictEqual(resolveReportDir(roDir), explicitDir);
      delete process.env[ENV_REPORT_DIR];

      // End-to-end CLI run with read-only cwd and read-only project succeeds and writes report under TMPDIR
      const scanEnv = {
        ...process.env,
        TMPDIR: customTmp,
        GATETEST_AIRGAP: '1',
        GATETEST_OFFLINE: '1',
        GATETEST_NO_TELEMETRY: '1',
        GATETEST_ENFORCE_STANDING: '1',
      };
      delete scanEnv.GATETEST_REPORT_DIR;
      delete scanEnv.GATETEST_NO_ARTIFACTS;
      const okRes = runNode(GATETEST_BIN, ['--suite', 'quick', '--parallel', '--format', 'json'], { cwd: roDir, env: scanEnv });
      assert.strictEqual(okRes.status, 0, `read-only scan failed:\n${okRes.stderr}\n${okRes.stdout}`);
      const doc = JSON.parse(okRes.stdout);
      assert.strictEqual(doc.gateStatus, 'PASSED');
      assert.deepStrictEqual(doc.failedModules, []);
      assert.ok(doc.report && doc.report.startsWith(customTmp), `expected report under TMPDIR (${customTmp}), got ${doc.report}`);
      assert.ok(fs.existsSync(doc.report), 'fallback report file exists on disk');

      // Negative control: explicit unwritable --report-dir MUST fail loudly (never silently redirect)
      const failRes = runNode(
        GATETEST_BIN,
        ['--project', roDir, '--module', 'syntax', '--report-dir', path.join(roOutBase, 'nested')],
        { cwd: roDir, env: scanEnv },
      );
      assert.notStrictEqual(failRes.status, 0, 'explicit unwritable --report-dir must not succeed');
      assert.match(failRes.stderr, /EACCES|EROFS|EPERM|Fatal error/i);
    } finally {
      if (prevReportDir !== undefined) process.env[ENV_REPORT_DIR] = prevReportDir;
      else delete process.env[ENV_REPORT_DIR];
      fs.chmodSync(roDir, 0o755);
      fs.chmodSync(roOutBase, 0o755);
      fs.rmSync(path.join(os.tmpdir(), 'gatetest-readonly'), { recursive: true, force: true });
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
