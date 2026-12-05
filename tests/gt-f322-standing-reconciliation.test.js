'use strict';

// =============================================================================
// GT-F.322 — Clopper-Pearson + Wilson standing reconciliation, ADR-034 §3/§7
// synthetic-only cap, ratchet against loosening, and DOCTRINE Rule 16 parity.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const standing = require(path.join(ROOT, 'src', 'core', 'rule-standing.js'));

function makeFindings(rule, count, { repos = 15, prefix = 'real' } = {}) {
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    rows.push({
      rule,
      module: 'security',
      repo: `${prefix}-org/repo-${i % repos}`,
      file: `src/file-${i}.js`,
      line: i + 1,
      verdict: 'real',
    });
  }
  return rows;
}

describe('GT-F.322: exact one-sided 95% Clopper-Pearson lower bound', () => {
  it('matches ADR-034 §3 published thresholds (59 clean / 93 total with 1 FP for 0.95; 299 clean / 473 total with 1 FP for 0.99)', () => {
    assert.ok(standing.clopperPearsonLowerBound(59, 59) >= 0.95);
    assert.ok(standing.clopperPearsonLowerBound(58, 58) < 0.95);
    assert.ok(standing.clopperPearsonLowerBound(92, 93) >= 0.95);
    assert.ok(standing.clopperPearsonLowerBound(91, 92) < 0.95);
    assert.ok(standing.clopperPearsonLowerBound(299, 299) >= 0.99);
    assert.ok(standing.clopperPearsonLowerBound(298, 298) < 0.99);
    assert.ok(standing.clopperPearsonLowerBound(472, 473) >= 0.99);
    assert.ok(standing.clopperPearsonLowerBound(471, 472) < 0.99);
  });

  it('handles edge cases fail-closed (n<=0 -> null, tp<=0 -> 0, invalid alpha -> null, NaN/Infinity -> null)', () => {
    assert.equal(standing.clopperPearsonLowerBound(0, 0), null);
    assert.equal(standing.clopperPearsonLowerBound(5, -1), null);
    assert.equal(standing.clopperPearsonLowerBound(0, 20), 0);
    assert.equal(standing.clopperPearsonLowerBound(10, 10, 0), null);
    assert.equal(standing.clopperPearsonLowerBound(10, 10, 1), null);
    assert.equal(standing.clopperPearsonLowerBound(NaN, 20), null);
    assert.equal(standing.clopperPearsonLowerBound(5, Infinity), null);
    assert.equal(standing.reconciledLowerBound(NaN, 20), null);
    assert.equal(standing.reconciledLowerBound(5, Infinity), null);
    // High-alpha regime (alpha > 0.5): upper bracket hi=1 finds exact root 1 - sqrt(0.1) ~= 0.6838.
    const cpHighAlpha = standing.clopperPearsonLowerBound(1, 2, 0.9);
    assert.ok(Math.abs(cpHighAlpha - (1 - Math.sqrt(0.1))) < 1e-9, `expected ~0.6838, got ${cpHighAlpha}`);
    // Low-tp regime: exact Clopper-Pearson is strictly tighter than Wilson.
    assert.ok(standing.clopperPearsonLowerBound(1, 20) < standing.wilsonLowerBound(1, 20));
  });
});

describe('GT-F.322: reconciled lower bound ratchet (bars only tighten)', () => {
  it('reconciledLowerBound never loosens past Wilson Z=1.96 or Clopper-Pearson alpha=0.05', () => {
    assert.ok(standing.PROVEN_BOUND >= 0.95, 'PROVEN_BOUND must not loosen below 0.95');
    assert.ok(standing.WARNING_BOUND >= 0.8, 'WARNING_BOUND must not loosen below 0.80');
    assert.ok(standing.MIN_JUDGED >= 20, 'MIN_JUDGED must not loosen below 20');
    assert.ok(standing.Z >= 1.96, 'Wilson Z must not loosen below 1.96');
    assert.ok(standing.CLOPPER_PEARSON_ALPHA <= 0.05, 'Clopper-Pearson alpha must not loosen above 0.05');

    for (const n of [1, 5, 16, 20, 25, 59, 72, 73, 94, 110, 200]) {
      for (const tp of [0, 1, Math.floor(n / 2), Math.max(0, n - 1), n]) {
        const r = standing.reconciledLowerBound(tp, n);
        const w = standing.wilsonLowerBound(tp, n);
        const cp = standing.clopperPearsonLowerBound(tp, n);
        assert.ok(r <= w + 1e-12, `reconciled(${tp}/${n})=${r} exceeded Wilson ${w}`);
        assert.ok(r <= cp + 1e-12, `reconciled(${tp}/${n})=${r} exceeded Clopper-Pearson ${cp}`);
      }
    }
    assert.ok(standing.reconciledLowerBound(73, 73) >= 0.95);
    assert.ok(standing.reconciledLowerBound(72, 72) < 0.95);
    assert.ok(standing.reconciledLowerBound(59, 59) < 0.95, 'reconciled bar must not loosen from 73 clean to 59 clean');
  });

  it('actionableMetricsForRule and actionableSummary use reconciledLowerBound without small-n split-brain inversion', () => {
    for (const n of [2, 5, 20, 73]) {
      const row = {
        ...standing.computeStanding({ rule: `security:clean-${n}`, module: 'security', tp: n, fp: 0, controlPairs: 1 }),
        judged: [{ source: 'oss', judgedOn: '2026-12-05', n, real: n, acceptable: 0, falsePositive: 0 }],
      };
      const metrics = standing.actionableMetricsForRule(row);
      assert.ok(
        metrics.actionableLowerBound <= row.lowerBound,
        `n=${n}: actionableLowerBound (${metrics.actionableLowerBound}) exceeded rule.lowerBound (${row.lowerBound})`,
      );
      assert.equal(
        metrics.actionableLowerBound,
        row.lowerBound,
        `n=${n}: with acceptable=0, actionableLowerBound must equal rule.lowerBound`,
      );
      const summary = standing.actionableSummary({ rules: [row] });
      assert.equal(summary.actionableLowerBound, row.lowerBound);
    }

    // Control: when acceptable > 0, actionableLowerBound stays strictly below rule.lowerBound.
    const inflated = {
      ...standing.computeStanding({ rule: 'security:mixed-5', module: 'security', tp: 5, fp: 0, controlPairs: 1 }),
      judged: [{ source: 'oss', judgedOn: '2026-12-05', n: 5, real: 2, acceptable: 3, falsePositive: 0 }],
    };
    const mInflated = standing.actionableMetricsForRule(inflated);
    assert.ok(mInflated.actionableLowerBound < inflated.lowerBound);
  });
});

describe('GT-F.322: control pairs for promotion and synthetic answer-key cap', () => {
  it('planted synthetic answer-key-only rule stays at warning even with 100 clean hits', () => {
    const ledger = standing.buildLedger({
      verdicts: [],
      plantedHits: [],
      precisionRules: [],
      controlPairs: new Map([['security:synthetic-rule', 2]]),
      demotions: {},
      judgedSources: [{
        id: 'answer-key-synth',
        source: { kind: 'answer-key', judgedOn: '2026-12-05' },
        apply: ['security:synthetic-rule'],
        verdicts: makeFindings('security:synthetic-rule', 100, { repos: 25, prefix: 'ak' }),
      }],
    });
    const row = ledger.rules.find((r) => r.ruleId === 'security:synthetic-rule');
    assert.equal(row.standing, 'warning');
    assert.equal(row.capAtWarning, true);
    assert.match(row.reason, /answer-key evidence requires >= 20 agreeing real-code findings/);
  });

  it('73 clean real-code judgements across >= 15 distinct repos reaches proven; 72 stays warning', () => {
    const run = (count) => standing.buildLedger({
      verdicts: [],
      plantedHits: [],
      precisionRules: [],
      controlPairs: new Map([['security:real-rule', 2]]),
      demotions: {},
      judgedSources: [{
        id: 'real-oss',
        source: { kind: 'real-world', judgedOn: '2026-12-05' },
        apply: ['security:real-rule'],
        verdicts: makeFindings('security:real-rule', count, { repos: 16, prefix: 'oss' }),
      }],
    }).rules.find((r) => r.ruleId === 'security:real-rule');

    const promoted = run(73);
    assert.equal(promoted.standing, 'proven');
    assert.ok(promoted.lowerBound >= 0.95);
    assert.equal(promoted.distinctRepos, 16);

    const shortByOne = run(72);
    assert.equal(shortByOne.standing, 'warning');
    assert.ok(shortByOne.lowerBound < 0.95);
  });
});

describe('GT-F.322: DOCTRINE Rule 16 wording matches code', () => {
  it('docs/DOCTRINE.md section 16 names Wilson, Clopper-Pearson, 0.95, 0.80, 20, and ADR-034 caps', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'docs', 'DOCTRINE.md'), 'utf8');
    const m = /## 16\.[^\n]*\n([\s\S]*?)(?=\n---|\n## )/.exec(doc);
    assert.ok(m, 'DOCTRINE.md must contain section 16');
    const section = m[1];
    assert.match(section, /Wilson/i);
    assert.match(section, /Clopper-Pearson/i);
    assert.match(section, /0\.95/);
    assert.match(section, /0\.80/);
    assert.match(section, /\b20\b/);
    assert.match(section, /73 clean/i);
    assert.match(section, /Bars only tighten/i);
  });
});
