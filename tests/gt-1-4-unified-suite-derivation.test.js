'use strict';

// Control-pair tests for [GT-1.4] unified-suite-derivation:
// deriving the quick-suite verdict honestly from a single --suite full scan.

const { describe, it } = require('node:test');
const assert = require('assert');
const { DEFAULT_CONFIG } = require('../src/core/config');
const {
  VERDICT,
  verifyQuickIsSubsetOfFull,
  verifySuiteSubset,
  deriveSuiteVerdictFromFull,
} = require('../src/core/unified-suite-derivation');

function buildCleanFullScan(overrides = {}, suites = DEFAULT_CONFIG.suites) {
  const results = suites.full.map((mod) => ({
    module: mod,
    passed: true,
    notChecked: false,
    checks: [{ name: `${mod}:ok`, passed: true, severity: 'info' }],
    errors: 0,
    warnings: 0,
    unparsedFiles: 0,
    ...(overrides[mod] || {}),
  }));
  const anyBlocked = results.some((r) => !r.passed && !r.notChecked);
  return { results, gateStatus: anyBlocked ? VERDICT.BLOCKED : VERDICT.PASSED };
}

describe('[GT-1.4] verifyQuickIsSubsetOfFull', () => {
  it('CONTROL 1a: real DEFAULT_CONFIG.suites.quick is a strict subset of suites.full', () => {
    const check = verifyQuickIsSubsetOfFull();
    assert.strictEqual(check.isSubset, true);
    assert.deepStrictEqual(check.missingFromFull, []);
    assert.strictEqual(check.quickCount, DEFAULT_CONFIG.suites.quick.length);
    assert.strictEqual(check.fullCount, DEFAULT_CONFIG.suites.full.length);
    assert.ok(check.fullOnlyModules.includes('security'));
    assert.ok(check.fullOnlyModules.includes('e2e'));
  });

  it('CONTROL 1b: detects suite drift and reports exact missingFromFull', () => {
    const drifted = { quick: ['lint', 'syntax', 'driftModule'], full: ['lint', 'syntax'] };
    const check = verifyQuickIsSubsetOfFull(drifted);
    assert.strictEqual(check.isSubset, false);
    assert.deepStrictEqual(check.missingFromFull, ['driftModule']);
  });

  it('fails closed on missing, empty, or malformed suite tables', () => {
    assert.strictEqual(verifyQuickIsSubsetOfFull(null).isSubset, false);
    assert.strictEqual(verifyQuickIsSubsetOfFull({ quick: [], full: ['lint'] }).isSubset, false);
    assert.strictEqual(verifySuiteSubset('missing', 'full', DEFAULT_CONFIG.suites).isSubset, false);
  });
});

describe('[GT-1.4] deriveSuiteVerdictFromFull control pairs', () => {
  it('CONTROL 1: full-only blocking findings leave derived quick PASSED while full is BLOCKED', () => {
    const fullScan = buildCleanFullScan({
      lint: { warnings: 2 },
      security: { passed: false, errors: 4, warnings: 7 },
      e2e: { passed: false, errors: 1, warnings: 3 },
    });
    assert.strictEqual(fullScan.gateStatus, VERDICT.BLOCKED);

    const quickVerdict = deriveSuiteVerdictFromFull(fullScan);
    assert.strictEqual(quickVerdict.status, VERDICT.PASSED);
    assert.strictEqual(quickVerdict.targetSuite, 'quick');
    assert.strictEqual(quickVerdict.derivedFrom, 'full');
    assert.strictEqual(quickVerdict.includedModules.length, DEFAULT_CONFIG.suites.quick.length);
    assert.deepStrictEqual(quickVerdict.missingModules, []);
    assert.deepStrictEqual(quickVerdict.notCheckedModules, []);
    assert.deepStrictEqual(quickVerdict.blockingModules, []);
    assert.strictEqual(quickVerdict.blockingCount, 0);
    assert.strictEqual(quickVerdict.warningCount, 2);

    const fullVerdict = deriveSuiteVerdictFromFull(fullScan, { targetSuite: 'full' });
    assert.strictEqual(fullVerdict.status, VERDICT.BLOCKED);
    assert.deepStrictEqual(fullVerdict.blockingModules, ['e2e', 'security']);
    assert.strictEqual(fullVerdict.blockingCount, 5);
    assert.strictEqual(fullVerdict.warningCount, 12);
  });

  it('CONTROL 2: blocking error in a quick module makes derived quick BLOCKED', () => {
    const fullScan = buildCleanFullScan({
      secrets: { passed: false, notChecked: false, errors: 2, warnings: 1 },
    });
    const derived = deriveSuiteVerdictFromFull(fullScan);
    assert.strictEqual(derived.status, VERDICT.BLOCKED);
    assert.deepStrictEqual(derived.blockingModules, ['secrets']);
    assert.strictEqual(derived.blockingCount, 2);
    assert.strictEqual(derived.warningCount, 1);
    assert.deepStrictEqual(derived.missingModules, []);
    assert.deepStrictEqual(derived.notCheckedModules, []);
  });

  it('CONTROL 2b: BLOCKED wins over NOT CHECKED when both occur in quick modules', () => {
    const fullScan = buildCleanFullScan({
      lint: { passed: false, notChecked: false, errors: 3 },
      syntax: { passed: true, notChecked: true },
    });
    fullScan.results = fullScan.results.filter((r) => r.module !== 'secrets');

    const derived = deriveSuiteVerdictFromFull(fullScan);
    assert.strictEqual(derived.status, VERDICT.BLOCKED);
    assert.deepStrictEqual(derived.blockingModules, ['lint']);
    assert.strictEqual(derived.blockingCount, 3);
    assert.deepStrictEqual(derived.notCheckedModules, ['syntax']);
    assert.deepStrictEqual(derived.missingModules, ['secrets']);
  });

  it('CONTROL 3a: missing quick module yields NOT CHECKED (never faking PASSED)', () => {
    const fullScan = buildCleanFullScan();
    fullScan.results = fullScan.results.filter((r) => r.module !== 'lint');
    const derived = deriveSuiteVerdictFromFull(fullScan);
    assert.strictEqual(derived.status, VERDICT.NOT_CHECKED);
    assert.deepStrictEqual(derived.missingModules, ['lint']);
    assert.deepStrictEqual(derived.blockingModules, []);
  });

  it('CONTROL 3b: notChecked quick module yields NOT CHECKED regardless of passed flag', () => {
    const markedFalse = buildCleanFullScan({ syntax: { passed: false, notChecked: true } });
    const resFalse = deriveSuiteVerdictFromFull(markedFalse);
    assert.strictEqual(resFalse.status, VERDICT.NOT_CHECKED);
    assert.deepStrictEqual(resFalse.notCheckedModules, ['syntax']);
    assert.deepStrictEqual(resFalse.blockingModules, []);

    const markedTrue = buildCleanFullScan({ syntax: { passed: true, notChecked: true } });
    const resTrue = deriveSuiteVerdictFromFull(markedTrue);
    assert.strictEqual(resTrue.status, VERDICT.NOT_CHECKED);
    assert.deepStrictEqual(resTrue.notCheckedModules, ['syntax']);
  });

  it('CONTROL 3c: unparsedFiles > 0 in a quick module yields NOT CHECKED', () => {
    const numeric = buildCleanFullScan({ syntax: { passed: true, notChecked: false, unparsedFiles: 2 } });
    assert.strictEqual(deriveSuiteVerdictFromFull(numeric).status, VERDICT.NOT_CHECKED);
    assert.deepStrictEqual(deriveSuiteVerdictFromFull(numeric).notCheckedModules, ['syntax']);

    const listForm = buildCleanFullScan({ syntax: { passed: true, unparsedFiles: ['bad.js'] } });
    assert.strictEqual(deriveSuiteVerdictFromFull(listForm).status, VERDICT.NOT_CHECKED);
  });

  it('handles partial checks, JSON CLI output shape, and fail-closed empty inputs', () => {
    const suites = { quick: ['lint', 'terraform'], full: ['lint', 'terraform', 'security'] };
    const jsonShape = {
      gateStatus: 'BLOCKED',
      modules: {
        list: [
          { module: 'lint', status: 'passed', notChecked: false },
          { module: 'terraform', status: 'skipped', notChecked: true, kind: 'not_applicable' },
          { module: 'security', status: 'failed', notChecked: false },
        ],
      },
      issues: [
        { module: 'lint', severity: 'warning', blocking: false },
        { module: 'security', severity: 'error', blocking: true },
      ],
    };
    const derived = deriveSuiteVerdictFromFull(jsonShape, { targetSuite: 'quick', suites });
    assert.strictEqual(derived.status, VERDICT.PASSED);
    assert.strictEqual(derived.warningCount, 1);
    assert.strictEqual(derived.blockingCount, 0);

    const partialClean = {
      results: [
        { module: 'lint', passed: true, checks: [{ name: 'lint:p', passed: true, notChecked: true, partial: true }] },
        { module: 'terraform', passed: true },
      ],
    };
    assert.strictEqual(deriveSuiteVerdictFromFull(partialClean, { suites }).status, VERDICT.NOT_CHECKED);

    const partialBlocked = {
      results: [
        {
          module: 'lint',
          passed: false,
          checks: [
            { name: 'lint:err', passed: false, severity: 'error' },
            { name: 'lint:p', passed: true, notChecked: true, partial: true },
          ],
        },
        { module: 'terraform', passed: true },
      ],
    };
    assert.strictEqual(deriveSuiteVerdictFromFull(partialBlocked, { suites }).status, VERDICT.BLOCKED);

    assert.strictEqual(deriveSuiteVerdictFromFull(null).status, VERDICT.NOT_CHECKED);
    assert.strictEqual(deriveSuiteVerdictFromFull({ results: [], gateStatus: 'PASSED' }).status, VERDICT.NOT_CHECKED);
    assert.strictEqual(deriveSuiteVerdictFromFull(buildCleanFullScan(), { targetSuite: 'nope' }).status, VERDICT.NOT_CHECKED);
  });
});
