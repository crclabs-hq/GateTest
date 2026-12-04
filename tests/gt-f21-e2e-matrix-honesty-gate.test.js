'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  classifyE2eMatrixResults,
  evaluatePrSubsetGateDecision,
  auditRepoE2eMatrix,
} = require('../src/core/e2e-matrix-honesty-gate');

const REPO_ROOT = path.resolve(__dirname, '..');

describe('GT-F.21: classifyE2eMatrixResults three-state honesty', () => {
  it('control (negative): all-passing E2E matrix returns PASSED with honestRed=false', () => {
    const res = classifyE2eMatrixResults({
      passed: 512, failed: 0, skipped: 0, notChecked: 0, durationMs: 766000,
      files: [
        { file: 'landing.spec.ts', passed: 24, failed: 0, skipped: 0, notChecked: 0, durationMs: 18000 },
        { file: 'admin-tokens.spec.ts', passed: 14, failed: 0, skipped: 0, notChecked: 0, durationMs: 22000 },
      ],
    });
    assert.equal(res.status, 'PASSED');
    assert.equal(res.honestRed, false);
    assert.equal(res.counts.passed, 512);
    assert.equal(res.counts.total, 512);
    assert.equal(res.realFailures.length, 0);
    assert.equal(res.envGapFailures.length, 0);
    assert.ok(res.files.every((f) => f.status === 'PASSED'));
  });

  it('refuses PASSED when any test is NOT CHECKED, skipped, or report is missing', () => {
    const skippedRun = classifyE2eMatrixResults({
      passed: 510, failed: 0, skipped: 2, notChecked: 0, durationMs: 700000,
      files: [{ file: 'landing.spec.ts', passed: 10, failed: 0, skipped: 2, notChecked: 0, durationMs: 12000 }],
    });
    assert.equal(skippedRun.status, 'NOT CHECKED');
    assert.equal(skippedRun.honestRed, true);
    assert.equal(skippedRun.files[0].status, 'NOT CHECKED');

    const ncRun = classifyE2eMatrixResults({ passed: 500, failed: 0, skipped: 0, notChecked: 12, durationMs: 600000 });
    assert.equal(ncRun.status, 'NOT CHECKED');
    assert.equal(ncRun.honestRed, true);

    const missingRun = classifyE2eMatrixResults(null);
    assert.equal(missingRun.status, 'NOT CHECKED');
    assert.equal(missingRun.honestRed, true);
  });

  it('separates missing colour-emoji font env gap from product failures yet keeps NOT CHECKED', () => {
    const pwReport = {
      stats: { expected: 509, unexpected: 1, flaky: 0, skipped: 0, duration: 742000 },
      suites: [{
        file: 'admin-tokens.spec.ts',
        specs: [{
          title: 'GLYPH CONTROL PAIR detects colour emoji pixels',
          tests: [{
            status: 'unexpected',
            projectName: 'system',
            results: [{
              error: { message: 'Error: no colour emoji font on this host: glyph pixel checks cannot see colour — cannot tell is not a pass' },
            }],
          }],
        }],
      }],
    };
    const res = classifyE2eMatrixResults(pwReport);
    assert.equal(res.status, 'NOT CHECKED');
    assert.equal(res.honestRed, true);
    assert.equal(res.realFailures.length, 0);
    assert.equal(res.envGapFailures.length, 1);
    assert.equal(res.envGapFailures[0].envGap, 'missing-color-emoji-font');
    assert.equal(res.envGaps[0].id, 'missing-color-emoji-font');
    assert.equal(res.envGaps[0].area, 'fonts');
    assert.equal(res.files[0].status, 'NOT CHECKED');
  });

  it('classifies missing Chromium binary as env gap NOT CHECKED (never PASSED)', () => {
    const res = classifyE2eMatrixResults({
      passed: 0, failed: 1, skipped: 0, notChecked: 0, durationMs: 4000,
      failures: [{ file: 'landing.spec.ts', title: 'home loads', error: "browserType.launch: Executable doesn't exist at /opt/pw/chromium" }],
    });
    assert.equal(res.status, 'NOT CHECKED');
    assert.equal(res.realFailures.length, 0);
    assert.equal(res.envGaps[0].id, 'missing-browser-binary');
  });

  it('marks real product regression as BLOCKED even alongside a runner env gap', () => {
    const pureProduct = classifyE2eMatrixResults({
      passed: 511, failed: 1, skipped: 0, notChecked: 0, durationMs: 760000,
      failures: [{ file: 'landing.spec.ts', title: 'renders canonical CTA', error: 'AssertionError: expect(locator).toHaveText("Run scan") failed' }],
    });
    assert.equal(pureProduct.status, 'BLOCKED');
    assert.equal(pureProduct.honestRed, true);
    assert.equal(pureProduct.realFailures.length, 1);
    assert.equal(pureProduct.envGapFailures.length, 0);

    const mixed = classifyE2eMatrixResults({
      passed: 510, failed: 2, skipped: 0, notChecked: 0, durationMs: 760000,
      failures: [
        { file: 'admin-tokens.spec.ts', title: 'emoji glyph', error: 'no colour emoji font on this host' },
        { file: 'landing.spec.ts', title: 'header link', error: 'Expected 200, received 500' },
      ],
    });
    assert.equal(mixed.status, 'BLOCKED');
    assert.equal(mixed.realFailures.length, 1);
    assert.equal(mixed.envGapFailures.length, 1);
  });
});

describe('GT-F.21: evaluatePrSubsetGateDecision with GT-0.2 durations', () => {
  const gt02Timings = {
    'landing.spec.ts': 18000,
    'onboarding-landing.spec.ts': 15000,
    'onboarding-cli-quick-speed.spec.ts': 12000,
    'tap-targets.spec.ts': 25000,
    'admin-tokens.spec.ts': 140000,
    'support-agent.spec.ts': 195000,
  };

  it('recommends gate-pr-subset when fast critical specs fit PR budget and marks excluded NOT CHECKED', () => {
    const decision = evaluatePrSubsetGateDecision({
      fileDurationsMs: gt02Timings, prTimeBudgetMs: 60000, maxSubsetFiles: 3,
      criticalSpecs: ['landing.spec.ts', 'onboarding-landing.spec.ts'],
    });
    assert.equal(decision.decision, 'gate-pr-subset');
    assert.equal(decision.prGateEnabled, true);
    assert.deepEqual(decision.selectedFiles, ['landing.spec.ts', 'onboarding-landing.spec.ts', 'onboarding-cli-quick-speed.spec.ts']);
    assert.equal(decision.selectedDurationMs, 45000);
    assert.equal(decision.excludedStatus, 'NOT CHECKED');
    assert.equal(decision.nightlyFallback, true);
    assert.deepEqual(decision.excludedFiles, ['admin-tokens.spec.ts', 'support-agent.spec.ts', 'tap-targets.spec.ts']);
  });

  it('recommends keep-nightly-only when critical specs exceed PR budget or timings are missing', () => {
    const overBudget = evaluatePrSubsetGateDecision({
      fileDurationsMs: gt02Timings, prTimeBudgetMs: 90000, maxSubsetFiles: 4, criticalSpecs: ['admin-tokens.spec.ts'],
    });
    assert.equal(overBudget.decision, 'keep-nightly-only');
    assert.equal(overBudget.prGateEnabled, false);
    assert.equal(overBudget.prCoverageStatus, 'NOT CHECKED');
    assert.deepEqual(overBudget.selectedFiles, []);

    const missingTiming = evaluatePrSubsetGateDecision({
      fileDurationsMs: {}, prTimeBudgetMs: 60000, criticalSpecs: ['landing.spec.ts'],
    });
    assert.equal(missingTiming.decision, 'keep-nightly-only');
    assert.equal(missingTiming.prCoverageStatus, 'NOT CHECKED');
  });
});

describe('GT-F.21: auditRepoE2eMatrix real-repo and control-pair checks', () => {
  it('audits the real GateTest repo read-only and verifies spec inventory + nightly honesty', () => {
    const audit = auditRepoE2eMatrix(REPO_ROOT);
    assert.equal(audit.status, 'PASSED');
    assert.equal(audit.specDir, 'website/e2e');
    assert.ok(audit.specCount >= 21, `expected >= 21 specs, got ${audit.specCount}`);
    assert.ok(audit.matrixSpecCount >= 14, `expected >= 14 MATRIX_SPECS, got ${audit.matrixSpecCount}`);
    assert.equal(audit.nightlyHonestyChecksExist, true);
    assert.equal(audit.workflowChecks.hasEmojiFontProbe, true);
    assert.equal(audit.workflowChecks.blocksPrMergeGate, false);
  });

  it('control pair: flags missing workflow as NOT CHECKED and dishonest workflow as BLOCKED', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f21-audit-'));
    try {
      assert.equal(auditRepoE2eMatrix(tmp).status, 'NOT CHECKED');
      fs.mkdirSync(path.join(tmp, 'website/e2e'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'website/e2e/smoke.spec.ts'), 'export {};\n');
      fs.mkdirSync(path.join(tmp, '.github/workflows'), { recursive: true });
      fs.writeFileSync(path.join(tmp, '.github/workflows/e2e.yml'), 'name: E2E\non:\n  push:\njobs:\n  run:\n    steps:\n      - run: echo ok\n');
      const dishonest = auditRepoE2eMatrix(tmp);
      assert.equal(dishonest.status, 'BLOCKED');
      assert.equal(dishonest.nightlyHonestyChecksExist, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
