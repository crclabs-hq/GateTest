'use strict';

// Control pairs for [GT-F.309] (KI 252): offline ESLint resolver, CLI
// package-size budget gate, and shell-free ESLint invocation builder.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const {
  DEFAULT_PACKED_BUDGET_BYTES,
  DEFAULT_UNPACKED_BUDGET_BYTES,
  resolveOfflineEslintBinary,
  evaluateCliPackageSizeBudget,
  buildOfflineEslintInvocation,
} = require('../src/core/cli-eslint-offline');

function writeFile(filePath, content = '#!/usr/bin/env node\n') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

describe('[GT-F.309] resolveOfflineEslintBinary (control pairs)', () => {
  it('PRIORITY (a): target repo node_modules/.bin/eslint beats bundled CLI and override', () => {
    const targetDir = makeTempDir('gt-f309-target-');
    const cliRoot = makeTempDir('gt-f309-cli-');
    const targetBin = writeFile(path.join(targetDir, 'node_modules', '.bin', 'eslint'));
    writeFile(path.join(cliRoot, 'node_modules', 'eslint', 'bin', 'eslint.js'));
    const overrideBin = writeFile(path.join(targetDir, 'custom-eslint.js'));

    const res = resolveOfflineEslintBinary({ targetDir, cliRoot, overridePath: overrideBin, allowedRoots: [targetDir], platform: 'linux' });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'RESOLVED');
    assert.equal(res.source, 'target_repo');
    assert.equal(res.binaryPath, targetBin);
    assert.equal(res.networkAttempted, false);
  });

  it('PRIORITY (a) win32 & js-entry: resolves node_modules/eslint/bin/eslint.js without shell shim', () => {
    const targetDir = makeTempDir('gt-f309-win-');
    const jsEntry = writeFile(path.join(targetDir, 'node_modules', 'eslint', 'bin', 'eslint.js'));
    writeFile(path.join(targetDir, 'node_modules', '.bin', 'eslint.cmd'), '@echo off\r\n');

    const res = resolveOfflineEslintBinary({ targetDir, allowBundledFallback: false, platform: 'win32' });
    assert.equal(res.ok, true);
    assert.equal(res.source, 'target_repo');
    assert.equal(res.binaryPath, jsEntry);
    assert.equal(res.isJsEntrypoint, true);
  });

  it('PRIORITY (b): target without node_modules falls back offline to CLI bundled eslint', () => {
    const targetDir = makeTempDir('gt-f309-empty-target-');
    const cliRoot = makeTempDir('gt-f309-bundled-cli-');
    const customBin = writeFile(path.join(cliRoot, 'node_modules', 'eslint', 'lib', 'cli-bin.js'));
    writeFile(path.join(cliRoot, 'node_modules', 'eslint', 'package.json'), JSON.stringify({ name: 'eslint', version: '9.0.0', bin: { eslint: './lib/cli-bin.js' } }));

    const res = resolveOfflineEslintBinary({ targetDir, cliRoot });
    assert.equal(res.ok, true);
    assert.equal(res.source, 'cli_bundled');
    assert.equal(fs.realpathSync(res.binaryPath), fs.realpathSync(customBin));
    assert.equal(res.networkAttempted, false);
  });

  it('PRIORITY (c) control pair: override inside allowedRoots passes; outside or symlink escape is rejected', () => {
    const allowedDir = makeTempDir('gt-f309-allowed-');
    const outsideDir = makeTempDir('gt-f309-outside-');
    const emptyCli = makeTempDir('gt-f309-nocli-');
    const safeBin = writeFile(path.join(allowedDir, 'eslint-local.js'));
    const evilBin = writeFile(path.join(outsideDir, 'evil-eslint.js'));
    const escapeLink = path.join(allowedDir, 'escape-eslint.js');
    fs.symlinkSync(evilBin, escapeLink);

    const okRes = resolveOfflineEslintBinary({ targetDir: allowedDir, cliRoot: emptyCli, overridePath: safeBin, allowedRoots: [allowedDir] });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.source, 'override');
    assert.equal(okRes.binaryPath, fs.realpathSync(safeBin));

    for (const badPath of [evilBin, escapeLink]) {
      const badRes = resolveOfflineEslintBinary({ targetDir: allowedDir, cliRoot: emptyCli, overridePath: badPath, allowedRoots: [allowedDir] });
      assert.equal(badRes.ok, false);
      assert.equal(badRes.status, 'NOT CHECKED');
      assert.equal(badRes.reason, 'eslint_unavailable_offline');
      assert.equal(badRes.binaryPath, null);
      assert.equal(badRes.networkAttempted, false);
      assert.equal(badRes.overrideRejected, true);
    }
  });

  it('THREE-STATE HONESTY: missing offline binary returns NOT CHECKED and never uses npx', () => {
    const emptyTarget = makeTempDir('gt-f309-no-target-');
    const emptyCli = makeTempDir('gt-f309-no-cli-');
    const res = resolveOfflineEslintBinary({ targetDir: emptyTarget, cliRoot: emptyCli });
    assert.deepEqual(res, {
      ok: false, status: 'NOT CHECKED', reason: 'eslint_unavailable_offline',
      source: null, binaryPath: null, isJsEntrypoint: false, networkAttempted: false,
    });
  });
});

describe('[GT-F.309] evaluateCliPackageSizeBudget (control pairs)', () => {
  it('NEGATIVE CONTROL (quiet): bundled eslint under packed/unpacked limits with clean deps passes', () => {
    const manifest = { dependencies: { acorn: '^8.17.0', eslint: '^9.39.5' }, devDependencies: { 'js-yaml': '^4.3.2' } };
    const res = evaluateCliPackageSizeBudget(manifest, { packed: 8 * 1024 * 1024, unpacked: 32 * 1024 * 1024 }, { requireEslintInDependencies: true });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'PASSED');
    assert.equal(res.eslintSection, 'dependencies');
    assert.equal(res.budgetBytes, DEFAULT_PACKED_BUDGET_BYTES);
    assert.equal(res.unpackedBudgetBytes, DEFAULT_UNPACKED_BUDGET_BYTES);
    assert.deepEqual(res.violations, []);
  });

  it('POSITIVE CONTROL: rejects over-budget tarball, over-budget unpacked, and disallowed dev deps in dependencies', () => {
    const manifest = { dependencies: { eslint: '^9.39.5', playwright: '^1.50.0', typescript: '^5.8.0' }, devDependencies: { eslint: '^9.39.5' } };
    const res = evaluateCliPackageSizeBudget(manifest, { packed: 16 * 1024 * 1024, unpacked: 65 * 1024 * 1024 });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'BLOCKED');
    const codes = res.violations.map((v) => v.code);
    assert.ok(codes.includes('tarball_budget_exceeded'));
    assert.ok(codes.includes('unpacked_budget_exceeded'));
    assert.ok(codes.includes('duplicate_eslint_declaration'));
    assert.equal(res.violations.filter((v) => v.code === 'disallowed_runtime_dependency').length, 2);
  });

  it('FAIL-CLOSED: blocks missing/invalid manifest, negative bytes, and devDependencies when dependencies required', () => {
    assert.equal(evaluateCliPackageSizeBudget(null, 1024).status, 'BLOCKED');
    assert.equal(evaluateCliPackageSizeBudget({ dependencies: {} }, -1).status, 'BLOCKED');
    assert.equal(evaluateCliPackageSizeBudget({ dependencies: {} }, Number.NaN).status, 'BLOCKED');
    const realPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const shipped = evaluateCliPackageSizeBudget(realPkg, 4 * 1024 * 1024, { requireEslintInDependencies: true });
    assert.equal(shipped.status, 'PASSED');
    assert.equal(shipped.eslintSection, 'dependencies');
    const devOnly = { ...realPkg, dependencies: { ...realPkg.dependencies }, devDependencies: { ...realPkg.devDependencies, eslint: realPkg.dependencies.eslint } };
    delete devOnly.dependencies.eslint;
    assert.equal(evaluateCliPackageSizeBudget(devOnly, 4 * 1024 * 1024).eslintSection, 'devDependencies');
    const strictBundle = evaluateCliPackageSizeBudget(devOnly, 4 * 1024 * 1024, { requireEslintInDependencies: true });
    assert.equal(strictBundle.status, 'BLOCKED');
    assert.equal(strictBundle.violations[0].code, 'eslint_not_in_dependencies');
  });
});

describe('[GT-F.309] buildOfflineEslintInvocation (control pairs)', () => {
  it('POSITIVE & NEGATIVE CONTROLS: emits shell-free flat/legacy args without npx and blocks flag injection', () => {
    const flatRepo = makeTempDir('gt-f309-flat-');
    writeFile(path.join(flatRepo, 'eslint.config.mjs'), 'export default [];\n');
    const flatInv = buildOfflineEslintInvocation(flatRepo, ['index.js'], { cliRoot: ROOT });
    assert.equal(flatInv.ok, true);
    assert.equal(flatInv.shell, false);
    assert.equal(flatInv.configMode, 'flat');
    assert.equal(flatInv.command, process.execPath);
    assert.equal(flatInv.env.ESLINT_USE_FLAT_CONFIG, 'true');
    assert.equal(flatInv.env.npm_config_offline, 'true');
    assert.ok(flatInv.args.includes('--config') && flatInv.args.includes('--') && flatInv.args.includes('index.js'));
    assert.ok(!flatInv.args.some((a) => /\bnpx\b/.test(a)));

    const legacyRepo = makeTempDir('gt-f309-legacy-');
    writeFile(path.join(legacyRepo, '.eslintrc.json'), '{}\n');
    const legacyInv = buildOfflineEslintInvocation(legacyRepo, ['app.js'], { cliRoot: ROOT });
    assert.equal(legacyInv.ok, true);
    assert.equal(legacyInv.configMode, 'legacy');
    assert.equal(legacyInv.env.ESLINT_USE_FLAT_CONFIG, 'false');
    assert.ok(legacyInv.args.includes('--no-eslintrc') && legacyInv.args.includes('--config'));

    const injected = buildOfflineEslintInvocation(flatRepo, ['--rule=no-undef:0'], { cliRoot: ROOT });
    assert.equal(injected.ok, false);
    assert.equal(injected.status, 'BLOCKED');
    assert.equal(injected.reason, 'invalid_file_argument');
  });

  it('NOT CHECKED when offline binary unavailable, and real-repo invocation executes cleanly', () => {
    const emptyDir = makeTempDir('gt-f309-inv-empty-');
    const missing = buildOfflineEslintInvocation(emptyDir, ['index.js'], { cliRoot: emptyDir });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 'NOT CHECKED');
    assert.equal(missing.reason, 'eslint_unavailable_offline');
    assert.equal(missing.command, null);

    const realInv = buildOfflineEslintInvocation(ROOT, ['src/core/cli-eslint-offline.js']);
    assert.equal(realInv.ok, true);
    assert.equal(realInv.source, 'target_repo');
    const ran = spawnSync(realInv.command, realInv.args, { cwd: realInv.cwd, env: realInv.env, encoding: 'utf8', shell: false });
    assert.equal(ran.status, 0, `eslint failed: ${ran.stderr || ran.stdout}`);
    const parsed = JSON.parse(ran.stdout);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].errorCount, 0);
  });

  it('CONTROL PAIR (version mismatch): bundled ESLint v9 returns NOT CHECKED on a repo pinning ESLint v8 (e.g. express), but runs on compatible ^8||^9 or ^9', () => {
    const v8Repo = makeTempDir('gt-f309-v8-');
    writeFile(path.join(v8Repo, 'package.json'), JSON.stringify({ name: 'v8-app', devDependencies: { eslint: '8.47.0' } }));
    writeFile(path.join(v8Repo, '.eslintrc.json'), JSON.stringify({ rules: { 'no-unused-vars': 'error' } }));
    writeFile(path.join(v8Repo, 'index.js'), 'try { x(); } catch (e) {}\n');

    const mismatch = buildOfflineEslintInvocation(v8Repo, ['.'], { cliRoot: ROOT });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.status, 'NOT CHECKED');
    assert.equal(mismatch.reason, 'eslint_major_version_mismatch');
    assert.equal(mismatch.pinnedRange, '8.47.0');
    assert.match(String(mismatch.bundledVersion || ''), /^9\./);

    const dualRepo = makeTempDir('gt-f309-dual-');
    writeFile(path.join(dualRepo, 'package.json'), JSON.stringify({ name: 'dual-app', devDependencies: { eslint: '^8.57.0 || ^9.0.0' } }));
    writeFile(path.join(dualRepo, 'eslint.config.mjs'), 'export default [];\n');
    const dualInv = buildOfflineEslintInvocation(dualRepo, ['.'], { cliRoot: ROOT });
    assert.equal(dualInv.ok, true);
    assert.equal(dualInv.source, 'cli_bundled');

    const v9Repo = makeTempDir('gt-f309-v9-');
    writeFile(path.join(v9Repo, 'package.json'), JSON.stringify({ name: 'v9-app', devDependencies: { eslint: '^9.10.0' } }));
    writeFile(path.join(v9Repo, 'eslint.config.mjs'), 'export default [];\n');
    const v9Inv = buildOfflineEslintInvocation(v9Repo, ['.'], { cliRoot: ROOT });
    assert.equal(v9Inv.ok, true);
    assert.equal(v9Inv.source, 'cli_bundled');

    // Control pairs for `>` with minor/patch zeros and whitespace-separated comparators
    const checkRange = (range, expectOk) => {
      const dir = makeTempDir('gt-f309-rng-');
      writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'rng-app', devDependencies: { eslint: range } }));
      writeFile(path.join(dir, 'eslint.config.mjs'), 'export default [];\n');
      const inv = buildOfflineEslintInvocation(dir, ['.'], { cliRoot: ROOT });
      assert.equal(inv.ok, expectOk, `range "${range}" expected ok=${expectOk}, got ${JSON.stringify(inv)}`);
      if (!expectOk) assert.equal(inv.reason, 'eslint_major_version_mismatch');
    };
    for (const okRange of ['>9.0.0', '>9.0', '>9.0.0 <10.0.0', '> 9.0.0 < 10.0.0', '>= 8.0.0', '>= 9.0.0', '<9.1.0']) {
      checkRange(okRange, true);
    }
    for (const badRange of ['>9', '>9.x', '< 9.0.0', '>= 8.0.0 < 9.0.0', '^ 8.47.0']) {
      checkRange(badRange, false);
    }
  });
});
