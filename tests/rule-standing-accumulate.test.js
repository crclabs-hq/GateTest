'use strict';
// Judged verdicts accumulate across every file in reliability-corpus/verdicts/
// before MIN_JUDGED is applied (Doctrine 16, ADR-021 "Accumulation").
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const standing = require('../src/core/rule-standing');

const RULE = 'lint:noisy';
const mk = (id, judgedOn, apply, rows) => ({ id, source: { judgedOn, repository: 'r' }, apply, verdicts: rows });
const rows = (from, count, verdict = 'real', rule = RULE) =>
  Array.from({ length: count }, (_, k) => ({ module: 'lint', rule, verdict, fingerprint: `f${from + k}` }));
const ledger = (sources) => standing.buildLedger({ judgedSources: sources, controlPairs: new Map([[RULE, 1]]) });
const row = (l, rule = RULE) => l.rules.find((r) => r.ruleId === rule);

describe('accumulation across judged files', () => {
  it('12 + 12 distinct verdicts on an applied rule accumulate to 24 (past MIN_JUDGED, bound 0.86: warning)', () => {
    const l = ledger([mk('a', '2026-11-21', [RULE], rows(0, 12)), mk('b', '2026-11-22', [], rows(100, 12))]);
    assert.equal(row(l).tp, 24);
    assert.equal(row(l).held, undefined);
    assert.equal(row(l).standing, 'warning');
    assert.equal(row(l).judged.length, 2);
  });
  it('40 + 40 distinct clean verdicts accumulate to 80 and prove the rule; either file alone cannot', () => {
    const a = mk('a', '2026-11-21', [RULE], rows(0, 40));
    const b = mk('b', '2026-11-22', [], rows(100, 40));
    assert.equal(row(ledger([a, b])).standing, 'proven');
    assert.notEqual(row(ledger([a])).standing, 'proven');
  });
  it('control: the same 12 duplicated across two files stay 12 and held', () => {
    const l = ledger([mk('a', '2026-11-21', [RULE], rows(0, 12)), mk('b', '2026-11-22', [RULE], rows(0, 12))]);
    assert.equal(row(l).tp, 0);
    assert.equal(row(l).held.evidence.n, 12);
    assert.notEqual(row(l).standing, 'proven');
  });
  it('control: 25 verdicts but no apply anywhere does not move', () => {
    const l = ledger([mk('a', '2026-11-21', [], rows(0, 13)), mk('b', '2026-11-22', [], rows(100, 12))]);
    assert.equal(row(l).tp, 0);
    assert.match(row(l).held.reason, /not in the apply list/);
  });
  it('duplicates fall back to (repo, file, line, rule) when there is no fingerprint', () => {
    const at = (line) => ({ module: 'lint', rule: RULE, verdict: 'real', file: 'a.js', line });
    const mkRows = (from, c) => Array.from({ length: c }, (_, k) => at(from + k));
    const l = ledger([mk('a', '2026-11-21', [RULE], mkRows(0, 12)), mk('b', '2026-11-22', [RULE], mkRows(0, 12))]);
    assert.equal(row(l).held.evidence.n, 12);
  });
  it('a disagreement: the later judgedOn wins and the conflict is reported', () => {
    const early = mk('a', '2026-11-21', [RULE], [...rows(0, 19), { module: 'lint', rule: RULE, verdict: 'real', fingerprint: 'x' }]);
    const late = mk('b', '2026-11-22', [], [{ module: 'lint', rule: RULE, verdict: 'false-positive', fingerprint: 'x' }]);
    const l = ledger([early, late]);
    assert.equal(row(l).fp, 1);
    assert.equal(row(l).tp, 19);
    assert.deepEqual(l.judgedConflicts, [{ rule: RULE, n: 1 }]);
  });
  it('file order does not change the output', () => {
    const srcs = [mk('a', '2026-11-21', [RULE], rows(0, 12)), mk('b', '2026-11-22', [], [...rows(100, 12), { module: 'lint', rule: RULE, verdict: 'false-positive', fingerprint: 'f0' }]), mk('c', '2026-11-22', [], rows(200, 3))];
    const fwd = JSON.stringify(ledger(srcs));
    assert.equal(JSON.stringify(ledger([...srcs].reverse())), fwd);
    assert.equal(JSON.stringify(ledger([srcs[1], srcs[2], srcs[0]])), fwd);
  });
  it('a protected family keeps its warning floor whatever accumulates', () => {
    const rule = 'secrets:key';
    const l = standing.buildLedger({ judgedSources: [mk('a', '2026-11-21', [], rows(0, 30, 'false-positive', rule).map((v) => ({ ...v, module: 'secrets' })))], controlPairs: new Map() });
    assert.notEqual(row(l, rule).standing, 'unproven');
  });
});
