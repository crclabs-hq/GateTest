'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { computeStanding } = require('../src/core/rule-standing');
const {
  lowerBound95, buildSyntheticCorpus, scoreSecretsBenchmark,
  assertNoSecretLeakage, inspectExternalSuites,
} = require('../src/core/secrets-answer-key');
const { runSecretsBenchmark, formatTable } = require('../scripts/secrets-benchmark');

describe('GT-F.317 secrets answer-key benchmark harness', () => {
  it('fires on all 8 positive synthetic shapes and stays quiet on all 8 elided-docs negatives', async () => {
    const { report, secretTokens } = await runSecretsBenchmark();
    const { shapes, totals } = report.syntheticControls;

    assert.deepEqual(shapes.map((s) => s.shape), [
      'aws-access-key', 'github-pat', 'payment-live-key', 'anthropic-api-key',
      'slack-token', 'gitlab-pat', 'pem-private-key', 'generic-api-key',
    ]);
    const lb1 = computeStanding({ rule: 'secrets-benchmark', tp: 1, fp: 0 }).lowerBound;
    for (const row of shapes) {
      assert.equal(row.tp, 1, `positive catch required for ${row.shape}`);
      assert.equal(row.fn, 0, `zero misses required for ${row.shape}`);
      assert.equal(row.fp, 0, `zero false positives required for ${row.shape}`);
      assert.equal(row.tn, 1, `negative quiet required for ${row.shape}`);
      assert.equal(row.precision, 1);
      assert.equal(row.recall, 1);
      assert.equal(row.precisionLowerBound, lb1);
      assert.equal(row.recallLowerBound, lb1);
    }

    assert.equal(totals.tp, 8);
    assert.equal(totals.fp, 0);
    assert.equal(totals.fn, 0);
    assert.equal(totals.tn, 8);
    assert.equal(totals.precision, 1);
    assert.equal(totals.recall, 1);
    assert.equal(totals.precisionLowerBound, computeStanding({ rule: 'secrets-benchmark', tp: 8, fp: 0 }).lowerBound);
    assert.ok(secretTokens.length >= 8);
  });

  it('enforces the zero-secret-storage invariant on serialized JSON reports (control pair)', async () => {
    const { report, secretTokens } = await runSecretsBenchmark();
    const wire = JSON.stringify(report);
    const table = formatTable(report);

    assert.equal(report.secretValuesStored, false);
    assert.equal(report.leakageCheck.ok, true);
    assert.equal(report.leakageCheck.leakedCount, 0);
    assert.match(table, /TOTAL/);
    assert.match(table, /NOT CHECKED/);
    for (const tok of secretTokens) {
      assert.equal(wire.includes(tok), false, 'serialized report must never contain raw secret');
      assert.equal(table.includes(tok), false, 'formatted table must never contain raw secret');
    }

    const leaked = { ...report, accidental: secretTokens[0] };
    assert.throws(
      () => assertNoSecretLeakage(leaked, secretTokens),
      (err) => err instanceof Error && /Secret leakage detected/.test(err.message) && !err.message.includes(secretTokens[0]),
    );
  });

  it('reports NOT CHECKED with reason when external datasets are absent', () => {
    const absent = inspectExternalSuites(null);
    assert.deepEqual(absent.map((s) => s.name), ['gitleaks', 'FPSecretBench', 'SecretBench']);
    for (const suite of absent) {
      assert.equal(suite.status, 'NOT CHECKED');
      assert.ok(suite.reason && suite.reason.length > 0);
      assert.equal(suite.items, 0);
    }
    const emptyRoot = makeTempDir('gt-f317-empty-ext-');
    try {
      for (const suite of inspectExternalSuites(emptyRoot)) {
        assert.equal(suite.status, 'NOT CHECKED');
        assert.match(suite.reason, /dataset directory absent/);
      }
    } finally {
      fs.rmSync(emptyRoot, { recursive: true, force: true });
    }
  });

  it('scores an available external fixture directory on the same key with zero leakage', async () => {
    const root = makeTempDir('gt-f317-ext-suite-');
    try {
      const corpus = buildSyntheticCorpus();
      const glDir = path.join(root, 'gitleaks');
      fs.mkdirSync(path.join(glDir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(glDir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(glDir, '.gitignore'), 'node_modules/\n.env\n*.pem\n*.key\n');
      fs.writeFileSync(path.join(glDir, 'src/pos.js'), corpus.files['src/pos/aws-access-key.js']);
      fs.writeFileSync(path.join(glDir, 'docs/neg.md'), corpus.files['docs/neg/aws-access-key.md']);
      fs.writeFileSync(path.join(glDir, 'manifest.json'), JSON.stringify([
        { id: 'gl-aws-pos', shape: 'aws-access-key', file: 'src/pos.js', positive: true },
        { id: 'gl-aws-neg', shape: 'aws-access-key', file: 'docs/neg.md', positive: false },
      ]));

      const { report } = await runSecretsBenchmark({ fixtureDir: root });
      const gl = report.externalSuites.find((s) => s.name === 'gitleaks');
      assert.equal(gl.status, 'SCORED');
      assert.equal(gl.totals.tp, 1);
      assert.equal(gl.totals.fp, 0);
      assert.equal(gl.totals.fn, 0);
      assert.equal(gl.totals.tn, 1);
      assert.equal(report.externalSuites.find((s) => s.name === 'FPSecretBench').status, 'NOT CHECKED');
      assert.equal(report.externalSuites.find((s) => s.name === 'SecretBench').status, 'NOT CHECKED');
      assertNoSecretLeakage(report, corpus.secretTokens);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns null lower bounds when a shape has zero trials', () => {
    assert.equal(lowerBound95(0, 0), null);
    const scored = scoreSecretsBenchmark([], []);
    assert.equal(scored.totals.precision, null);
    assert.equal(scored.totals.recall, null);
    assert.equal(scored.totals.precisionLowerBound, null);
    assert.equal(scored.totals.recallLowerBound, null);
  });
});
