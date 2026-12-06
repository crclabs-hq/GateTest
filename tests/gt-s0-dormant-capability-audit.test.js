'use strict';

const { describe, it } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { makeTempDir } = require('./helpers/tmp-dir');
const {
  auditDormantModules,
  auditDormantFlags,
  auditRepoCapabilities,
} = require('../src/core/dormant-capability-audit');

function writeFiles(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  }
}

describe('auditDormantModules (GT-S.0 control pairs)', () => {
  it('POSITIVE: flags registered_not_in_suite and unregistered_dormant modules as BLOCKED', () => {
    const dir = makeTempDir('gt-s0-mod-pos-');
    writeFiles(dir, {
      'alpha.js': 'class Alpha extends BaseModule {}\nmodule.exports = Alpha;\n',
      'beta-dormant.js': 'class Beta extends BaseModule {}\nmodule.exports = Beta;\n',
      'orphan-check.js': 'class Orphan extends BaseModule {}\nmodule.exports = Orphan;\n',
      'wired-orphan.js': 'class WiredOrphan extends BaseModule {}\nmodule.exports = WiredOrphan;\n',
      'alpha-with-orphan.js': "require('./wired-orphan');\nclass A2 extends BaseModule {}\n",
    });
    const res = auditDormantModules({
      modulesDir: dir,
      registeredModules: {
        alpha: '../modules/alpha.js',
        alphaTwo: '../modules/alpha-with-orphan.js',
        beta: '../modules/beta-dormant.js',
      },
      suiteModules: new Set(['alpha', 'alphaTwo']),
    });
    assert.strictEqual(res.status, 'BLOCKED');
    assert.strictEqual(res.totalFiles, 5);
    assert.strictEqual(res.activeCount, 2);
    assert.deepStrictEqual(res.dormantModules, [
      { name: 'beta', file: 'beta-dormant.js', classification: 'registered_not_in_suite' },
    ]);
    assert.deepStrictEqual(res.unregisteredModules, [
      { file: 'orphan-check.js', classification: 'unregistered_dormant' },
      { file: 'wired-orphan.js', classification: 'unregistered_dormant' },
    ]);
  });

  it('CONTROL: returns PASSED when all modules are registered and in suites, excluding helpers/index', () => {
    const dir = makeTempDir('gt-s0-mod-clean-');
    writeFiles(dir, {
      'base-module.js': 'class BaseModule {}\nmodule.exports = BaseModule;\n',
      'index.js': 'module.exports = {};\n',
      'shared-helpers.js': 'module.exports = { ok: true };\n',
      'alpha-parser.js': 'module.exports = { parse: () => null };\n',
      'alpha.js': "const p = require('./alpha-parser');\nclass Alpha extends BaseModule {}\nmodule.exports = { Alpha, p };\n",
      'gamma.js': 'class Gamma extends BaseModule {}\nmodule.exports = Gamma;\n',
    });
    const res = auditDormantModules({
      modulesDir: dir,
      registeredModules: { alpha: '../modules/alpha.js', gamma: '../modules/gamma.js' },
      suiteModules: { quick: ['alpha'], standard: ['alpha', 'gamma'] },
    });
    assert.strictEqual(res.status, 'PASSED');
    assert.strictEqual(res.totalFiles, 2);
    assert.strictEqual(res.activeCount, 2);
    assert.strictEqual(res.helperCount, 4);
    assert.deepStrictEqual(res.dormantModules, []);
    assert.deepStrictEqual(res.unregisteredModules, []);
  });

  it('HONESTY: returns NOT CHECKED for missing dir, empty dir, or invalid inputs', () => {
    const missing = auditDormantModules({
      modulesDir: path.join(makeTempDir('gt-s0-miss-'), 'does-not-exist'),
      registeredModules: { a: '../modules/a.js' },
      suiteModules: ['a'],
    });
    assert.strictEqual(missing.status, 'NOT CHECKED');
    assert.ok(missing.reason);

    const empty = makeTempDir('gt-s0-empty-');
    fs.writeFileSync(path.join(empty, 'index.js'), 'module.exports = {};\n');
    assert.strictEqual(
      auditDormantModules({ modulesDir: empty, registeredModules: {}, suiteModules: [] }).status,
      'NOT CHECKED'
    );
    assert.strictEqual(
      auditDormantModules({ modulesDir: empty, registeredModules: null, suiteModules: [] }).status,
      'NOT CHECKED'
    );
  });
});

describe('auditDormantFlags (GT-S.0 control pairs)', () => {
  it('POSITIVE: flags built-but-off dormant flags and zero-call-site dead flags as BLOCKED', () => {
    const res = auditDormantFlags([
      { name: 'active_scan', defaultEnabled: true, wiredCallSites: 3, retired: false, ownerApprovalRequired: false },
      { name: 'built_but_off', defaultEnabled: false, wiredCallSites: 2, retired: false, ownerApprovalRequired: false },
      { name: 'dead_off', defaultEnabled: false, wiredCallSites: 0, retired: false, ownerApprovalRequired: false },
      { name: 'dead_on', defaultEnabled: true, wiredCallSites: 0, retired: false, ownerApprovalRequired: false },
    ]);
    assert.strictEqual(res.status, 'BLOCKED');
    assert.deepStrictEqual(res.dormantFlags.map((f) => f.name), ['built_but_off']);
    assert.deepStrictEqual(res.deadFlags.map((f) => f.name), ['dead_off', 'dead_on']);
    assert.deepStrictEqual(res.activeFlags.map((f) => f.name), ['active_scan']);
  });

  it('CONTROL: passes when flags are active, retired, or owner-approval-gated', () => {
    const res = auditDormantFlags([
      { name: 'cve_feed', defaultEnabled: true, wiredCallSites: 4, retired: false, ownerApprovalRequired: false },
      { name: 'old_flag', defaultEnabled: false, wiredCallSites: 0, retired: true, ownerApprovalRequired: false },
      { name: 'live_probe_gate', defaultEnabled: false, wiredCallSites: 5, retired: false, ownerApprovalRequired: true },
    ]);
    assert.strictEqual(res.status, 'PASSED');
    assert.deepStrictEqual(res.dormantFlags, []);
    assert.deepStrictEqual(res.deadFlags, []);
    assert.deepStrictEqual(res.activeFlags.map((f) => f.name), ['cve_feed']);
    assert.strictEqual(res.exemptFlags.length, 2);
  });

  it('HONESTY: returns NOT CHECKED on non-array or malformed flag definitions', () => {
    assert.strictEqual(auditDormantFlags(null).status, 'NOT CHECKED');
    assert.strictEqual(
      auditDormantFlags([{ name: 'bad', defaultEnabled: 'yes', wiredCallSites: 1 }]).status,
      'NOT CHECKED'
    );
    assert.strictEqual(
      auditDormantFlags([{ name: 'neg', defaultEnabled: true, wiredCallSites: -1 }]).status,
      'NOT CHECKED'
    );
  });
});

describe('auditRepoCapabilities (real repo + synthetic controls)', () => {
  it('REAL REPO: produces honest inventory of GateTest modules, registry, and suites', () => {
    const repoRoot = path.resolve(__dirname, '..');
    const report = auditRepoCapabilities(repoRoot);
    assert.strictEqual(report.status, 'BLOCKED');
    assert.ok(report.totalFiles >= 120, `expected >=120 modules, got ${report.totalFiles}`);
    assert.ok(report.activeCount >= 115, `expected >=115 active, got ${report.activeCount}`);
    assert.strictEqual(report.activeCount + report.dormantModules.length, report.totalFiles);
    assert.deepStrictEqual(report.unregisteredModules, []);
    assert.deepStrictEqual(
      report.dormantModules.map((m) => m.name),
      ['liveAuthBypass', 'liveIdor', 'livePathTraversal', 'liveSqlInjection', 'liveXss']
    );
  });

  it('CONTROL: returns PASSED on a clean synthetic repository', () => {
    const root = makeTempDir('gt-s0-repo-clean-');
    writeFiles(root, {
      'src/core/registry.js': "const BUILT_IN_MODULES = { alpha: '../modules/alpha.js' };\nmodule.exports = { BUILT_IN_MODULES };\n",
      'src/core/config.js': "const DEFAULT_CONFIG = { suites: { quick: ['alpha'] } };\nmodule.exports = { DEFAULT_CONFIG };\n",
      'src/modules/alpha.js': 'class Alpha extends BaseModule {}\nmodule.exports = Alpha;\n',
      'src/modules/base-module.js': 'class BaseModule {}\nmodule.exports = BaseModule;\n',
    });
    const report = auditRepoCapabilities(root);
    assert.strictEqual(report.status, 'PASSED');
    assert.strictEqual(report.totalFiles, 1);
    assert.strictEqual(report.activeCount, 1);
    assert.deepStrictEqual(report.dormantModules, []);
    assert.deepStrictEqual(report.unregisteredModules, []);
  });

  it('HONESTY: returns NOT CHECKED for unreadable repoRoot or unparseable registry.js', () => {
    assert.strictEqual(auditRepoCapabilities('').status, 'NOT CHECKED');
    assert.strictEqual(auditRepoCapabilities(path.join(makeTempDir('gt-s0-no-'), 'missing')).status, 'NOT CHECKED');
    const broken = makeTempDir('gt-s0-broken-');
    writeFiles(broken, {
      'src/core/registry.js': 'const BUILT_IN_MODULES = { broken: (;\n',
      'src/core/config.js': 'const DEFAULT_CONFIG = { suites: { quick: [] } };\n',
      'src/modules/a.js': 'module.exports = {};\n',
    });
    const res = auditRepoCapabilities(broken);
    assert.strictEqual(res.status, 'NOT CHECKED');
    assert.ok(res.reason.includes('cannot parse'));
  });
});
