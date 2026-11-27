'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const REPO_ROOT = path.resolve(__dirname, '..');
const RUNNER_PATH = path.join(REPO_ROOT, 'scripts', 'run-weekly-refinement.mjs');
const RUNNER_URL = pathToFileURL(RUNNER_PATH).href;

function makeScorecard({ train, holdout, crashCount = 0, records = [] }) {
  const totals = {
    total: train.total + holdout.total,
    TRUE_CATCH: train.TRUE_CATCH + holdout.TRUE_CATCH,
    BLIND_SPOT: train.BLIND_SPOT + holdout.BLIND_SPOT,
    STALE_FP: train.STALE_FP + holdout.STALE_FP,
    REGRESSION_NOISE: train.REGRESSION_NOISE + holdout.REGRESSION_NOISE,
    SKIPPED_UNAVAILABLE: 0,
  };
  return {
    schemaVersion: '1.0.0',
    mode: 'offline-replay',
    generatedAt: '2026-11-27T00:00:00.000Z',
    totals,
    train,
    holdout,
    byEcosystem: {},
    crashCount,
    p95ParseMs: 1.5,
    recommendedStandingChanges: [],
    records,
  };
}

describe('run-weekly-refinement: fail-closed anti-overfitting merge gate', () => {
  it('PASSES on clean train TRUE_CATCH improvement with 0 holdout regressions, 0 noise, and 0 crashes', async () => {
    const { evaluateRefinementDiff } = await import(RUNNER_URL);
    const before = makeScorecard({
      train: { total: 15, TRUE_CATCH: 1, BLIND_SPOT: 14, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
      holdout: { total: 5, TRUE_CATCH: 1, BLIND_SPOT: 4, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
      records: [
        { cveId: 'CVE-T-1', split: 'train', ecosystem: 'wordpress', package: 'p1', cwe: 'CWE-89', classification: 'BLIND_SPOT', vulnerable: { rules: [] }, patched: { rules: [] } },
        { cveId: 'CVE-T-2', split: 'train', ecosystem: 'npm', package: 'p2', cwe: 'CWE-601', classification: 'BLIND_SPOT', vulnerable: { rules: [] }, patched: { rules: [] } },
        { cveId: 'CVE-H-1', split: 'holdout', ecosystem: 'wordpress', package: 'h1', cwe: 'CWE-89', classification: 'TRUE_CATCH', vulnerable: { rules: ['wp-php:wpdb-sqli'] }, patched: { rules: [] } },
      ],
    });
    const after = makeScorecard({
      train: { total: 15, TRUE_CATCH: 3, BLIND_SPOT: 12, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
      holdout: { total: 5, TRUE_CATCH: 1, BLIND_SPOT: 4, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
      records: [
        { cveId: 'CVE-T-1', split: 'train', ecosystem: 'wordpress', package: 'p1', cwe: 'CWE-89', classification: 'TRUE_CATCH', vulnerable: { rules: ['wp-php:wpdb-sqli'] }, patched: { rules: [] } },
        { cveId: 'CVE-T-2', split: 'train', ecosystem: 'npm', package: 'p2', cwe: 'CWE-601', classification: 'TRUE_CATCH', vulnerable: { rules: ['cfg-taint:open-redirect'] }, patched: { rules: [] } },
        { cveId: 'CVE-H-1', split: 'holdout', ecosystem: 'wordpress', package: 'h1', cwe: 'CWE-89', classification: 'TRUE_CATCH', vulnerable: { rules: ['wp-php:wpdb-sqli'] }, patched: { rules: [] } },
      ],
    });

    const diff = evaluateRefinementDiff(before, after, { minTrainDelta: 2 });
    assert.equal(diff.gate.passed, true);
    assert.deepEqual(diff.gate.failures, []);
    assert.equal(diff.deltas.trainTrueCatch, 2);
    assert.equal(diff.deltas.holdoutTrueCatchRegressions, 0);
    assert.equal(diff.trainTransitions.length, 2);
    assert.ok(diff.trainTransitions.every((t) => t.cveId !== 'CVE-H-1'), 'holdout CVEs must never appear in transitions');
    assert.equal(diff.standingPromotionRecommendations.length, 2);
  });

  it('FAILS closed on holdout TRUE_CATCH regression even when train improves', async () => {
    const { evaluateRefinementDiff } = await import(RUNNER_URL);
    const before = makeScorecard({
      train: { total: 15, TRUE_CATCH: 1, BLIND_SPOT: 14, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
      holdout: { total: 5, TRUE_CATCH: 1, BLIND_SPOT: 4, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
      records: [
        { cveId: 'CVE-H-1', split: 'holdout', ecosystem: 'wordpress', package: 'h1', cwe: 'CWE-89', classification: 'TRUE_CATCH' },
      ],
    });
    const after = makeScorecard({
      train: { total: 15, TRUE_CATCH: 4, BLIND_SPOT: 11, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
      holdout: { total: 5, TRUE_CATCH: 0, BLIND_SPOT: 5, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
      records: [
        { cveId: 'CVE-H-1', split: 'holdout', ecosystem: 'wordpress', package: 'h1', cwe: 'CWE-89', classification: 'BLIND_SPOT' },
      ],
    });

    const diff = evaluateRefinementDiff(before, after);
    assert.equal(diff.gate.passed, false);
    assert.ok(diff.gate.failures.some((f) => /holdout TRUE_CATCH regressed/.test(f)));
  });

  it('FAILS closed on new REGRESSION_NOISE, holdout STALE_FP, crashCount > 0, or zero train improvement', async () => {
    const { evaluateRefinementDiff } = await import(RUNNER_URL);
    const base = makeScorecard({
      train: { total: 15, TRUE_CATCH: 1, BLIND_SPOT: 14, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
      holdout: { total: 5, TRUE_CATCH: 0, BLIND_SPOT: 5, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
    });

    const noisy = makeScorecard({
      train: { total: 15, TRUE_CATCH: 4, BLIND_SPOT: 11, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
      holdout: { total: 5, TRUE_CATCH: 0, BLIND_SPOT: 4, STALE_FP: 0, REGRESSION_NOISE: 1, SKIPPED_UNAVAILABLE: 0 },
    });
    const dNoisy = evaluateRefinementDiff(base, noisy);
    assert.equal(dNoisy.gate.passed, false);
    assert.ok(dNoisy.gate.failures.some((f) => /REGRESSION_NOISE/.test(f)));

    const staleAndCrash = makeScorecard({
      train: { total: 15, TRUE_CATCH: 1, BLIND_SPOT: 14, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
      holdout: { total: 5, TRUE_CATCH: 0, BLIND_SPOT: 4, STALE_FP: 1, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
      crashCount: 1,
    });
    const dBad = evaluateRefinementDiff(base, staleAndCrash);
    assert.equal(dBad.gate.passed, false);
    assert.ok(dBad.gate.failures.some((f) => /crash/.test(f)));
    assert.ok(dBad.gate.failures.some((f) => /holdout STALE_FP/.test(f)));
    assert.ok(dBad.gate.failures.some((f) => /below required minimum/.test(f)));
  });

  it('CLI exits 0 on pass and exits 1 on REGRESSION_NOISE while writing diff JSON atomically', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-weekly-ref-'));
    try {
      const beforePath = path.join(tmp, 'before.json');
      const goodAfter = path.join(tmp, 'good-after.json');
      const badAfter = path.join(tmp, 'bad-after.json');
      const outPath = path.join(tmp, 'diff.json');

      fs.writeFileSync(beforePath, JSON.stringify(makeScorecard({
        train: { total: 15, TRUE_CATCH: 1, BLIND_SPOT: 14, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
        holdout: { total: 5, TRUE_CATCH: 0, BLIND_SPOT: 5, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
      })));
      fs.writeFileSync(goodAfter, JSON.stringify(makeScorecard({
        train: { total: 15, TRUE_CATCH: 4, BLIND_SPOT: 11, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
        holdout: { total: 5, TRUE_CATCH: 0, BLIND_SPOT: 5, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
      })));
      fs.writeFileSync(badAfter, JSON.stringify(makeScorecard({
        train: { total: 15, TRUE_CATCH: 4, BLIND_SPOT: 11, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
        holdout: { total: 5, TRUE_CATCH: 0, BLIND_SPOT: 4, STALE_FP: 0, REGRESSION_NOISE: 1, SKIPPED_UNAVAILABLE: 0 },
      })));

      const okRun = spawnSync(process.execPath, [RUNNER_PATH, '--before', beforePath, '--after', goodAfter, '--out', outPath, '--min-train-delta', '2'], { encoding: 'utf8' });
      assert.equal(okRun.status, 0, okRun.stderr);
      const okDiff = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      assert.equal(okDiff.gate.passed, true);

      const badRun = spawnSync(process.execPath, [RUNNER_PATH, '--before', beforePath, '--after', badAfter, '--out', outPath], { encoding: 'utf8' });
      assert.equal(badRun.status, 1);
      const badDiff = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      assert.equal(badDiff.gate.passed, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
