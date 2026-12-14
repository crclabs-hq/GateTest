'use strict';

// GT-F.309 (KI 252): eslint ships in the CLI's dependencies, so a lint scan of
// a repo with no node_modules and no network runs ESLint instead of NOT CHECKED.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { evaluateCliPackageSizeBudget } = require('../src/core/cli-eslint-offline');
const LintModule = require('../src/modules/lint');

const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function fixture(prefix) {
  const dir = makeTempDir(prefix);
  fs.writeFileSync(path.join(dir, 'eslint.config.js'), 'module.exports = [{ rules: { "no-unused-vars": "error" } }];\n');
  fs.writeFileSync(path.join(dir, 'index.js'), 'var unused = 1;\n');
  return dir;
}

describe('GT-F.309 eslint in dependencies', () => {
  it('package.json declares eslint in dependencies only (size budget gate agrees)', () => {
    assert.ok(pkg.dependencies.eslint, 'eslint in dependencies');
    assert.equal(pkg.devDependencies.eslint, undefined);
    const verdict = evaluateCliPackageSizeBudget(pkg, { packed: 4797447, unpacked: 16165370 }, { requireEslintInDependencies: true });
    assert.equal(verdict.status, 'PASSED', JSON.stringify(verdict.violations));
  });

  it('CONTROL: with no resolvable ESLint anywhere the module says NOT CHECKED', async () => {
    const dir = fixture('gt-f309-ctl-');
    const emptyCli = makeTempDir('gt-f309-emptycli-');
    const checks = [];
    const result = { addCheck: (name, passed, d = {}) => checks.push({ name, passed, ...d }) };
    await new LintModule().run(result, { projectRoot: dir, eslintOptions: { cliRoot: emptyCli, allowBundledFallback: false } });
    const c = checks.find((x) => x.name === 'lint:eslint');
    assert.ok(c && c.notChecked, 'NOT CHECKED expected');
  });

  it('CLI lint scan of a repo with no node_modules, offline, runs ESLint', () => {
    const dir = fixture('gt-f309-cli-');
    assert.equal(fs.existsSync(path.join(dir, 'node_modules')), false);
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'gatetest.js'), '--module', 'lint', '--project', dir], {
      encoding: 'utf8', timeout: 90000,
      env: { ...process.env, NPM_CONFIG_OFFLINE: '1', npm_config_offline: 'true', GATETEST_NO_TELEMETRY: '1', npm_config_registry: 'http://127.0.0.1:9' },
    });
    const out = `${r.stdout}${r.stderr}`;
    assert.match(out, /ESLint no-unused-vars/);
    assert.doesNotMatch(out, /eslint_unavailable_offline|NOT CHECKED/);
  });
});
