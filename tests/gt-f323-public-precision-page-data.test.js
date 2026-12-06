'use strict';

const { describe, it } = require('node:test');
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');

const {
  DEFAULT_METHOD_NOTE,
  buildPublicPrecisionPageData,
  auditPublicPrecisionHonesty,
} = require('../src/core/public-precision-page-data');

const REAL_LEDGER_PATH = path.join(__dirname, '..', 'website', 'app', 'data', 'rule-standing.json');

function makeCleanLedger(overrides = {}) {
  return {
    schemaVersion: 1,
    sourceGeneratedAt: '2026-12-04T00:00:00Z',
    rules: [
      {
        ruleId: 'ci-security:tag-pin',
        standing: 'proven',
        n: 120,
        tp: 120,
        fp: 0,
        lowerBound: 0.9689,
        judged: [{ source: 'real-world-oss-2026-12-03', judgedOn: '2026-12-03', n: 120, real: 120, acceptable: 0, falsePositive: 0 }],
      },
      {
        ruleId: 'dockerfile:apt-split',
        standing: 'warning',
        n: 100,
        tp: 88,
        fp: 12,
        lowerBound: 0.8018,
        judged: [{ source: 'real-world-oss-2026-12-03', judgedOn: '2026-12-03', n: 100, real: 88, acceptable: 0, falsePositive: 12 }],
      },
      {
        ruleId: 'sql:drop-table',
        standing: 'unproven',
        n: 0,
        tp: 0,
        fp: 0,
        lowerBound: null,
      },
    ],
    ...overrides,
  };
}

describe('buildPublicPrecisionPageData', () => {
  it('builds an honest public view model from the real committed rule-standing.json', () => {
    const ledger = JSON.parse(fs.readFileSync(REAL_LEDGER_PATH, 'utf8'));
    const data = buildPublicPrecisionPageData(ledger, { generatedAt: '2026-12-04T12:00:00Z' });

    assert.equal(data.status, 'PASSED');
    assert.equal(data.generatedAt, '2026-12-04T12:00:00Z');
    assert.equal(data.methodNote, DEFAULT_METHOD_NOTE);
    assert.match(data.methodNote, /95%/);
    assert.match(data.methodNote, /real third-party/i);
    assert.match(data.methodNote, /synthetic trials never grant blocking standing/i);

    assert.equal(data.summary.totalRules, ledger.rules.length);
    assert.equal(data.summary.provenBlockingCount, ledger.counts.proven);
    assert.equal(data.summary.advisoryCount, ledger.counts.warning);
    assert.equal(data.summary.belowBarNotCheckedCount, ledger.counts.unproven);
    assert.equal(data.summary.totalJudged, data.summary.totalTp + data.summary.totalFp);
    assert.ok(data.summary.totalJudged > 0);
    assert.ok(data.summary.totalFp > 0, 'real ledger false positives are never hidden');
    assert.equal(data.summary.overallPrecision, Math.round((data.summary.totalTp / data.summary.totalJudged) * 10000) / 10000);

    const unjudgedRows = data.rules.filter((r) => r.judged === 0);
    const noisyRows = data.rules.filter((r) => r.fp > 0);
    assert.ok(unjudgedRows.length > 0, 'judged === 0 rules remain visible');
    assert.ok(noisyRows.length > 0, 'fp > 0 rules remain visible');
    assert.equal(unjudgedRows[0].precision, null);
    assert.equal(unjudgedRows[0].lowerBound95, null);

    const blockingSlice = data.rules.slice(0, data.summary.provenBlockingCount);
    assert.ok(blockingSlice.every((r) => r.standing === 'blocking' && r.lowerBound95 >= 0.95));
    const tagPin = data.rules.find((r) => r.ruleId === 'ci-security:tag-pin');
    assert.equal(tagPin.lastJudgedAt, '2026-12-03');

    const audit = auditPublicPrecisionHonesty(data);
    assert.equal(audit.status, 'PASSED');
    assert.deepEqual(audit.violations, []);
  });

  it('sorts rows deterministically by standing tier, judged count desc, then ruleId asc', () => {
    const data = buildPublicPrecisionPageData(makeCleanLedger());
    assert.deepEqual(
      data.rules.map((r) => [r.ruleId, r.standing, r.judged]),
      [
        ['ci-security:tag-pin', 'blocking', 120],
        ['dockerfile:apt-split', 'advisory', 100],
        ['sql:drop-table', 'NOT CHECKED', 0],
      ],
    );
  });

  it('returns NOT CHECKED for missing, empty, or corrupt ledgers and never fabricates metrics', () => {
    const cases = [
      null,
      {},
      { rules: [] },
      makeCleanLedger({ rules: [{ ruleId: 'a:b', standing: 'proven', n: 5, tp: 4, fp: 0, lowerBound: 0.5 }] }),
      makeCleanLedger({ rules: [{ ruleId: 'a:b', standing: 'unknown', n: 0, tp: 0, fp: 0, lowerBound: null }] }),
      makeCleanLedger({ rules: [{ ruleId: 'a:b', standing: 'unproven', n: 0, tp: 0, fp: 0, lowerBound: 0.99 }] }),
      makeCleanLedger({ rules: [{ ruleId: 'dup:rule', standing: 'unproven', n: 0, tp: 0, fp: 0, lowerBound: null }, { ruleId: 'dup:rule', standing: 'unproven', n: 0, tp: 0, fp: 0, lowerBound: null }] }),
    ];
    for (const bad of cases) {
      const out = buildPublicPrecisionPageData(bad, { generatedAt: '2026-12-04T00:00:00Z' });
      assert.equal(out.status, 'NOT CHECKED');
      assert.equal(out.summary.overallPrecision, null);
      assert.deepEqual(out.rules, []);
      assert.equal(auditPublicPrecisionHonesty(out).status, 'NOT CHECKED');
    }
  });
});

describe('auditPublicPrecisionHonesty control pairs', () => {
  it('blocks deaf-scanner 0% noise / 0 false positives claims when totalJudged === 0 or provenBlockingCount === 0', () => {
    const zeroJudged = buildPublicPrecisionPageData({
      rules: [{ ruleId: 'sql:drop-table', standing: 'unproven', n: 0, tp: 0, fp: 0, lowerBound: null }],
    });
    const r1 = auditPublicPrecisionHonesty({ ...zeroJudged, headline: '0% noise across all repositories' });
    assert.equal(r1.status, 'BLOCKED');
    assert.ok(r1.violations.some((v) => v.code === 'DEAF_SCANNER_ZERO_NOISE_CLAIM'));

    const zeroBlocking = buildPublicPrecisionPageData({
      rules: [{ ruleId: 'tls:unverified', standing: 'warning', n: 33, tp: 33, fp: 0, lowerBound: 0.8957 }],
    });
    const r2 = auditPublicPrecisionHonesty({ ...zeroBlocking, headline: '0 false positives in production' });
    assert.equal(r2.status, 'BLOCKED');
    assert.ok(r2.violations.some((v) => v.code === 'DEAF_SCANNER_ZERO_NOISE_CLAIM'));
  });

  it('allows an honest 0 false positives statement when backed by proven blocking rules and totalFp === 0 (quiet control)', () => {
    const provenOnly = buildPublicPrecisionPageData({
      rules: [{ ruleId: 'ci-security:tag-pin', standing: 'proven', n: 120, tp: 120, fp: 0, lowerBound: 0.9689 }],
    });
    const audit = auditPublicPrecisionHonesty({ ...provenOnly, headline: '0 false positives across 120 judged findings' });
    assert.equal(audit.status, 'PASSED');
    assert.deepEqual(audit.violations, []);

    const contradicted = buildPublicPrecisionPageData(makeCleanLedger());
    const badAudit = auditPublicPrecisionHonesty({ ...contradicted, headline: '0 false positives' });
    assert.equal(badAudit.status, 'BLOCKED');
    assert.ok(badAudit.violations.some((v) => v.code === 'CONTRADICTED_ZERO_NOISE_CLAIM'));
  });

  it('blocks rules marked blocking with lowerBound95 < 0.95 or judged < 20, while allowing advisory below 0.95', () => {
    const belowBound = buildPublicPrecisionPageData({
      rules: [{ ruleId: 'dockerfile:apt-split', standing: 'proven', n: 107, tp: 94, fp: 13, lowerBound: 0.8032 }],
    });
    const a1 = auditPublicPrecisionHonesty(belowBound);
    assert.equal(a1.status, 'BLOCKED');
    assert.ok(a1.violations.some((v) => v.code === 'BLOCKING_BELOW_LOWER_BOUND'));

    const tooFew = buildPublicPrecisionPageData({
      rules: [{ ruleId: 'ci:tiny-sample', standing: 'proven', n: 10, tp: 10, fp: 0, lowerBound: 0.96 }],
    });
    const a2 = auditPublicPrecisionHonesty(tooFew);
    assert.equal(a2.status, 'BLOCKED');
    assert.ok(a2.violations.some((v) => v.code === 'BLOCKING_BELOW_MIN_JUDGED'));

    const advisoryControl = buildPublicPrecisionPageData({
      rules: [{ ruleId: 'dockerfile:apt-split', standing: 'warning', n: 107, tp: 94, fp: 13, lowerBound: 0.8032 }],
    });
    assert.equal(auditPublicPrecisionHonesty(advisoryControl).status, 'PASSED');
  });

  it('blocks omitted totalJudged, lowerBound95, methodNote, or stripped noisy rows', () => {
    const clean = buildPublicPrecisionPageData(makeCleanLedger());

    const noMethod = auditPublicPrecisionHonesty({ ...clean, methodNote: '' });
    assert.equal(noMethod.status, 'BLOCKED');
    assert.ok(noMethod.violations.some((v) => v.code === 'MISSING_METHOD_NOTE'));

    const noTotal = auditPublicPrecisionHonesty({ ...clean, summary: { ...clean.summary, totalJudged: undefined } });
    assert.equal(noTotal.status, 'BLOCKED');
    assert.ok(noTotal.violations.some((v) => v.code === 'MISSING_TOTAL_JUDGED'));

    const { lowerBound95: _omit, ...rowWithoutBound } = clean.rules[0];
    const noBound = auditPublicPrecisionHonesty({ ...clean, rules: [rowWithoutBound, ...clean.rules.slice(1)] });
    assert.equal(noBound.status, 'BLOCKED');
    assert.ok(noBound.violations.some((v) => v.code === 'MISSING_LOWER_BOUND_95'));

    const strippedNoisy = auditPublicPrecisionHonesty({ ...clean, rules: clean.rules.filter((r) => r.fp === 0) });
    assert.equal(strippedNoisy.status, 'BLOCKED');
    assert.ok(strippedNoisy.violations.some((v) => v.code === 'SUMMARY_RULES_MISMATCH'));
  });
});
