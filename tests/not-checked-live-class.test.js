'use strict';

// The class test for "reports success while doing nothing" (Doctrine 1 and 6).
//
// Every registered module runs through its real module API on an EMPTY temp
// directory, with no URL, no endpoint and no network. A module that has looked
// at nothing must say so: a check marked `notChecked` or `notApplicable`
// (src/core/not-checked.js, the one definition). The offender is a module that
// records only plain passing checks and no evidence of having looked.
//
// The allow-list is the measured debt on 2026-11-13, written down so that it can
// only SHRINK: a module that is not on it and offends fails this test, so a new
// module (or a regression in one of the live modules fixed by this work) cannot
// slide back to a silent pass. Entries are removed, never added, as owners mark
// their empty-tree check. (Entries that stopped offending are not flagged here:
// the branch fix/audit-gate-false-pass marks several of them and this file must
// not depend on which branch lands first.)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { makeTempDir } = require('./helpers/tmp-dir');
const { ModuleRegistry } = require('../src/core/registry');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const BaseModule = require('../src/modules/base-module');

// ── allow-list ───────────────────────────────────────────────────────────

// Owned by other in-flight branches: the ten wp-* modules are being changed by
// fix/wp-probe-precision and fix/wp-data-honesty. Matched by prefix because those
// branches also rename checks.
const OWNED_BY_OTHER_BRANCHES = /^wp[A-Z]/;

// Static analysers whose only output on an empty tree is a plain passing
// `<name>:no-files` (or equivalent) check that names what was inspected: zero
// files. That is true but unmarked, so a green tick prints for work that was not
// done. Not legitimate; known debt outside this work package's file list
// (src/modules/* beyond the live modules, and src/core/*). The branch
// fix/audit-gate-false-pass marks some of them; the rest need the same one-line
// `notApplicable: true`.
const STATIC_NO_FILES = [
  'syntax', 'lint', 'codeQuality', 'visual', 'accessibility', 'performance', 'security', 'seo', 'links',
  'compatibility', 'dataIntegrity', 'fakeFixDetector',
  'python', 'go', 'rust', 'java', 'ruby', 'php', 'csharp', 'kotlin', 'swift', 'sbom', 'dockerfile',
  'ciSecurity', 'shell', 'sqlMigrations', 'terraform', 'kubernetes', 'promptSafety', 'deadCode',
  'secretRotation', 'webHeaders', 'typescriptStrictness', 'undefinedRef', 'flakyTests', 'errorSwallow',
  'nPlusOne', 'retryHygiene', 'raceCondition', 'resourceLeak', 'ssrf', 'hardcodedUrl', 'envVars',
  'asyncIteration', 'homoglyph', 'openapiDrift', 'prSize', 'prQuality', 'redos', 'cronExpression',
  'datetimeBug', 'importCycle', 'spineHealth', 'moneyFloat', 'logPii', 'featureFlag', 'tlsSecurity',
  'cookieSecurity', 'crossFileTaint', 'deployScriptValidator', 'serviceConsistency', 'nativeBundlerGuard',
  'authBypass', 'aiHallucination', 'claudeCompliance', 'duplicateCode', 'trpcContract', 'webhookPayload',
  'deployReadiness', 'deployContract', 'bashSafety', 'envIntegrity', 'systemd', 'rollbackHonesty',
  'forensicStub', 'noSlop', 'integrationTests',
];

// Their `<name>:noop` / `:no-key` check says (in words) that the probe did not
// run, but does not mark it. Same debt, different shape: live probes that need a
// target, and AI modules that need a key.
const SAYS_NOTHING_RAN_UNMARKED = [
  'liveSqlInjection', 'liveXss', 'livePathTraversal', 'liveAuthBypass', 'liveIdor',
  'intentVerification', 'regressionPredictor', 'architectureDrift',
];

// Records zero checks. The runner change in fix/audit-gate-false-pass files a
// zero-check module NOT CHECKED; until it lands this module is a plain pass.
const ZERO_CHECKS_OWNED_BY_RUNNER_BRANCH = ['cacheHeaders'];

// memory is plumbing, not a quality check: it records state in the scanned tree
// and exposes config._memory. It is kept out of this work's behaviour changes on
// purpose (reclassifying it changes the module count and tier contents, which
// are the owner's decision); see the options in the package report.
const PLUMBING = ['memory'];

const ALLOWED = new Set([
  ...STATIC_NO_FILES, ...SAYS_NOTHING_RAN_UNMARKED, ...ZERO_CHECKS_OWNED_BY_RUNNER_BRANCH, ...PLUMBING,
]);

// Fixed by this work: these must never be offenders, and must never be allow-listed.
const MUST_SAY_NOT_CHECKED = [
  'liveCrawler', 'explorer', 'chaos', 'runtimeErrors', 'visualRegression', 'interactiveElements',
  'performanceBudget', 'mobileRendering', 'formTesting', 'consoleErrors', 'designSystemCompliance',
  'mutation', 'aiGuardrails', 'apiHealth', 'crossBrowser', 'estate',
];

// ── the one definition of "claims clean without having looked" ───────────

function marked(checks) {
  return checks.some((c) => c && (c.notChecked === true || c.notApplicable === true));
}
function looked(checks) {
  return checks.some((c) => c && (c.evidence === true || c.passed === false));
}
function claimsCleanWithoutLooking(checks) {
  return !marked(checks) && !looked(checks);
}

async function runOnEmptyTree(mod, name, dir) {
  const result = new TestResult(name);
  const config = new GateTestConfig(dir);
  await Promise.race([
    mod.run(result, config),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${name} did not finish in 20s`)), 20000)),
  ]);
  return result.checks;
}

// ── positive control: the detector can fail ──────────────────────────────

class StubModule extends BaseModule {
  constructor(name, record) { super(name, 'stub'); this.record = record; }
  async run(result) { this.record(result, this); }
}

test('control: a stub that passes while checking nothing IS caught; honest stubs are not', async () => {
  const dir = makeTempDir('gt-nc-class-ctl-');
  const silent = new StubModule('silent', (r) => r.addCheck('silent:config', true, { severity: 'info', message: 'No URL configured' }));
  assert.equal(claimsCleanWithoutLooking(await runOnEmptyTree(silent, 'silent', dir)), true, 'the detector must catch a silent pass');

  const zero = new StubModule('zero', () => {});
  assert.equal(claimsCleanWithoutLooking(await runOnEmptyTree(zero, 'zero', dir)), true, 'zero checks is also a silent pass');

  const honest = new StubModule('honest', (r, m) => m._notChecked(r, 'no URL was given'));
  assert.equal(claimsCleanWithoutLooking(await runOnEmptyTree(honest, 'honest', dir)), false);

  const applicable = new StubModule('na', (r) => r.addCheck('na:none', true, { severity: 'info', notApplicable: true, message: 'nothing of this kind' }));
  assert.equal(claimsCleanWithoutLooking(await runOnEmptyTree(applicable, 'na', dir)), false);

  const finder = new StubModule('finder', (r) => r.addCheck('finder:bad', false, { severity: 'warning', message: 'found' }));
  assert.equal(claimsCleanWithoutLooking(await runOnEmptyTree(finder, 'finder', dir)), false);
});

// ── the class test ───────────────────────────────────────────────────────

test('no registered module reports clean on an empty tree with no target unless it is on the allow-list', async () => {
  // No URL / endpoint may come from the environment of whoever runs the test.
  for (const k of Object.keys(process.env)) {
    if (/^GATETEST_.*(URL|ENDPOINT)$/.test(k)) delete process.env[k];
  }
  const registry = new ModuleRegistry();
  registry.loadBuiltIn();
  const names = registry.list();
  assert.ok(names.length >= 124, `expected the full registry, got ${names.length}`);

  const dir = makeTempDir('gt-nc-class-');
  const offenders = [];
  const crashed = [];
  for (const name of names) {
    try {
      const checks = await runOnEmptyTree(registry.get(name), name, dir);
      if (claimsCleanWithoutLooking(checks)) offenders.push(name);
    } catch (err) {
      crashed.push(`${name}: ${err.message}`);
    }
  }
  assert.deepEqual(crashed, [], 'a module that throws on an empty tree is its own defect');

  const unexpected = offenders.filter((n) => !ALLOWED.has(n) && !OWNED_BY_OTHER_BRANCHES.test(n));
  assert.deepEqual(unexpected, [],
    'these modules pass on an empty tree without saying they looked at nothing. Mark the check `notChecked` ' +
    '(this._notChecked(result, reason) when it could not look) or `notApplicable` (nothing of this kind), ' +
    'never a plain passing info check.');
});

test('the modules fixed by this work are not on the allow-list and are not offenders', async () => {
  for (const name of MUST_SAY_NOT_CHECKED) {
    assert.ok(!ALLOWED.has(name), `${name} must not be allow-listed`);
  }
  const registry = new ModuleRegistry();
  registry.loadBuiltIn();
  const dir = makeTempDir('gt-nc-class-fixed-');
  for (const name of MUST_SAY_NOT_CHECKED) {
    const checks = await runOnEmptyTree(registry.get(name), name, dir);
    assert.ok(marked(checks), `${name} must say NOT CHECKED with no target; got ${JSON.stringify(checks.map((c) => c.name))}`);
  }
});

test('every allow-list entry is a registered module (a rename cannot hide an offender)', () => {
  const registry = new ModuleRegistry();
  registry.loadBuiltIn();
  const names = new Set(registry.list());
  for (const n of ALLOWED) assert.ok(names.has(n), `${n} is on the allow-list but is not a registered module`);
});
