'use strict';

// =============================================================================
// ADR-034 §3 & §7 promotion guards in src/core/rule-standing.js (GT-F.322):
//   1. Per-repository sampling cap: at most MAX_PER_REPO (5) TPs credited per
//      repository per rule; FPs are never dropped.
//   2. Repository diversity floor: repo-attributed evidence needs at least
//      max(12, ceil(tp / 5)) distinct repositories to earn `proven` standing.
//   3. Answer-key corroboration: a source with `source.kind === 'answer-key'`
//      is capped at `warning` unless real-code evidence has n >= 20 and agrees
//      (Wilson 95% lower bound >= WARNING_BOUND).
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const standing = require('../src/core/rule-standing');

const RULE = 'security:test-proven-guard';
const controlPairs = new Map([[RULE, 1]]);
const rowOf = (ledger, rule = RULE) => ledger.rules.find((r) => r.ruleId === rule);

function makeRepoRows(repoCount, perRepo, verdict = 'real', prefix = 'r') {
  const out = [];
  let idx = 0;
  for (let r = 0; r < repoCount; r += 1) {
    for (let k = 0; k < perRepo; k += 1) {
      idx += 1;
      out.push({
        module: 'security',
        rule: RULE,
        verdict,
        repo: `${prefix}-repo-${r}`,
        fingerprint: `${prefix}-${r}-${k}-${idx}`,
      });
    }
  }
  return out;
}

describe('ADR-034 §3 per-repository sampling cap & diversity floor', () => {
  it('control pair: 15 distinct repos x 5 TPs (=75, bound >= 0.95) earns proven; 1 repo x 80 TPs is capped to 5 and stays held', () => {
    const diverse = standing.buildLedger({
      judgedSources: [{
        id: 'diverse-real-world',
        source: { judgedOn: '2026-12-03', kind: 'real-world' },
        apply: [RULE],
        verdicts: makeRepoRows(15, 5, 'real', 'div'),
      }],
      controlPairs,
    });
    const dRow = rowOf(diverse);
    assert.equal(dRow.standing, 'proven');
    assert.equal(dRow.tp, 75);
    assert.equal(dRow.fp, 0);
    assert.equal(dRow.distinctRepos, 15);
    assert.ok(dRow.lowerBound >= standing.PROVEN_BOUND);

    const singleRepo = standing.buildLedger({
      judgedSources: [{
        id: 'single-repo-spam',
        source: { judgedOn: '2026-12-03', kind: 'real-world' },
        apply: [RULE],
        verdicts: makeRepoRows(1, 80, 'real', 'one'),
      }],
      controlPairs,
    });
    const sRow = rowOf(singleRepo);
    assert.notEqual(sRow.standing, 'proven');
    assert.equal(sRow.tp, 0, 'capped to 5 < MIN_JUDGED, so held');
    assert.equal(sRow.held.evidence.n, 5);
  });

  it('false positives are NEVER dropped by the per-repository cap', () => {
    const verdicts = [
      ...makeRepoRows(1, 10, 'real', 'mixed'),
      ...makeRepoRows(1, 20, 'false-positive', 'mixed-fp').map((v) => ({ ...v, repo: 'mixed-repo-0' })),
    ];
    const ledger = standing.buildLedger({
      judgedSources: [{
        id: 'fp-never-capped',
        source: { judgedOn: '2026-12-03', kind: 'real-world' },
        apply: [RULE],
        verdicts,
      }],
      controlPairs,
    });
    const r = rowOf(ledger);
    assert.equal(r.tp, 5, 'TPs capped at 5 per repo');
    assert.equal(r.fp, 20, 'all 20 FPs counted against the rule');
    assert.equal(r.standing, 'unproven');
  });

  it('10 distinct repos x 8 TPs (=50 after 5/repo cap) is below proven; 12 repos is minimum floor', () => {
    assert.equal(standing.minDistinctRepos(20), 12);
    assert.equal(standing.minDistinctRepos(75), 15);
    const ledger = standing.buildLedger({
      judgedSources: [{
        id: 'ten-repos',
        source: { judgedOn: '2026-12-03', kind: 'real-world' },
        apply: [RULE],
        verdicts: makeRepoRows(10, 8, 'real', 'ten'),
      }],
      controlPairs,
    });
    const r = rowOf(ledger);
    assert.equal(r.tp, 50);
    assert.equal(r.distinctRepos, 10);
    assert.equal(r.standing, 'warning');
  });
});

describe('ADR-034 §7 answer-key corroboration gate', () => {
  it('synthetic answer-key alone (80 TPs, 0 FPs) is capped at warning and cannot earn proven', () => {
    const keyRows = Array.from({ length: 80 }, (_, k) => ({
      module: 'security', rule: RULE, verdict: 'real', fingerprint: `ak-${k}`,
    }));
    const ledger = standing.buildLedger({
      judgedSources: [{
        id: 'synthetic-key',
        source: { judgedOn: '2026-12-03', kind: 'answer-key' },
        apply: [RULE],
        verdicts: keyRows,
      }],
      controlPairs,
    });
    const r = rowOf(ledger);
    assert.equal(r.tp, 80);
    assert.equal(r.standing, 'warning');
    assert.equal(r.capAtWarning, true);
    assert.match(r.reason, /answer-key evidence requires >= 20 agreeing real-code findings/);
    // Runtime standingFor agrees with the ledger's capAtWarning
    const stamp = standing.standingFor(RULE, 'security', { ledger });
    assert.equal(stamp.state, 'warning');
  });

  it('control: answer-key (60 TPs) + agreeing real-code source (20 TPs across 12 repos) earns proven', () => {
    const keyRows = Array.from({ length: 60 }, (_, k) => ({
      module: 'security', rule: RULE, verdict: 'real', fingerprint: `ak-${k}`,
    }));
    const realRows = [
      ...makeRepoRows(8, 2, 'real', 'real'),
      ...makeRepoRows(4, 1, 'real', 'real2'),
    ];
    const ledger = standing.buildLedger({
      judgedSources: [
        { id: 'synthetic-key', source: { judgedOn: '2026-12-02', kind: 'answer-key' }, apply: [RULE], verdicts: keyRows },
        { id: 'real-corroboration', source: { judgedOn: '2026-12-03', kind: 'realvuln' }, apply: [RULE], verdicts: realRows },
      ],
      controlPairs,
    });
    const r = rowOf(ledger);
    assert.equal(r.tp, 80);
    assert.equal(r.fp, 0);
    assert.equal(r.standing, 'proven');
    assert.equal(r.capAtWarning, undefined);
    const stamp = standing.standingFor(RULE, 'security', { ledger });
    assert.equal(stamp.state, 'proven');
  });

  it('control: answer-key (80 TPs) + real-code source with high FP rate (10 TP, 10 FP) stays capped at warning', () => {
    const keyRows = Array.from({ length: 80 }, (_, k) => ({
      module: 'security', rule: RULE, verdict: 'real', fingerprint: `ak-${k}`,
    }));
    const realRows = [
      ...Array.from({ length: 10 }, (_, k) => ({ module: 'security', rule: RULE, verdict: 'real', fingerprint: `rt-${k}` })),
      ...Array.from({ length: 10 }, (_, k) => ({ module: 'security', rule: RULE, verdict: 'false-positive', fingerprint: `rf-${k}` })),
    ];
    const ledger = standing.buildLedger({
      judgedSources: [
        { id: 'synthetic-key', source: { judgedOn: '2026-12-02', kind: 'answer-key' }, apply: [RULE], verdicts: keyRows },
        { id: 'noisy-real', source: { judgedOn: '2026-12-03', kind: 'real-world' }, apply: [RULE], verdicts: realRows },
      ],
      controlPairs,
    });
    const r = rowOf(ledger);
    assert.notEqual(r.standing, 'proven');
  });
});
