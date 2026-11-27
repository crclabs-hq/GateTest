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
    const l = ledger([mk('a', '2026-11-21', [RULE], rows(0, 12)), mk('b', '2026-11-22', [RULE], rows(100, 12))]);
    assert.equal(row(l).tp, 24);
    assert.equal(row(l).held, undefined);
    assert.equal(row(l).standing, 'warning');
    assert.equal(row(l).judged.length, 2);
  });
  it('40 + 40 distinct clean verdicts accumulate to 80 and prove the rule; either file alone cannot', () => {
    const a = mk('a', '2026-11-21', [RULE], rows(0, 40));
    const b = mk('b', '2026-11-22', [RULE], rows(100, 40));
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
  it('a disagreement is conservative: judged FP in one file and real in another is a false positive, whichever file is later', () => {
    const fps = Array.from({ length: 25 }, (_, k) => ({ module: 'lint', rule: RULE, verdict: 'false-positive', fingerprint: `d${k}` }));
    const tps = fps.map((v) => ({ ...v, verdict: 'real' }));
    for (const [fa, fb] of [[fps, tps], [tps, fps]]) {
      const l = ledger([mk('a', '2026-11-21', [RULE], fa), mk('b', '2026-11-22', [RULE], fb)]);
      assert.equal(row(l).tp, 0);
      assert.equal(row(l).fp, 25);
      assert.deepEqual(l.judgedConflicts, [{ rule: RULE, n: 25 }]);
    }
  });
  it('control: two files that agree (real in both) keep the finding true, no conflict', () => {
    const l = ledger([mk('a', '2026-11-21', [RULE], rows(0, 25)), mk('b', '2026-11-22', [RULE], rows(0, 25, 'acceptable'))]);
    assert.equal(row(l).tp, 25);
    assert.equal(row(l).fp, 0);
    assert.equal(l.judgedConflicts, undefined);
  });
  it('an unsure judgement counts against the rule: unsure plus real is unsure, not a true positive', () => {
    const base = rows(0, 25);
    const unsure = base.map((v) => ({ ...v, verdict: 'unsure' }));
    const l = ledger([mk('a', '2026-11-21', [RULE], base), mk('b', '2026-11-22', [RULE], unsure)]);
    assert.equal(row(l).tp, 0);
    assert.equal(row(l).fp, 25);
    assert.equal(l.judgedConflicts, undefined);
  });
  it('identity unifies across files: a fingerprint in one and none in the other is one finding, not two', () => {
    const loc = (k, fingerprint) => ({ module: 'lint', rule: RULE, verdict: 'real', file: 'a.js', line: k, ...(fingerprint ? { fingerprint: `g${k}` } : {}) });
    const withFp = Array.from({ length: 25 }, (_, k) => loc(k, true));
    const noFp = Array.from({ length: 25 }, (_, k) => loc(k, false));
    const l = ledger([mk('a', '2026-11-21', [RULE], withFp), mk('b', '2026-11-22', [RULE], noFp)]);
    assert.equal(row(l).tp, 25);
    assert.equal(row(l).held, undefined);
  });
  it('identity chains: a row with both keys bridges a fingerprint-only row and a location-only row', () => {
    const fpOnly = { module: 'lint', rule: RULE, verdict: 'real', fingerprint: 'z' };
    const locOnly = { module: 'lint', rule: RULE, verdict: 'real', file: 'a.js', line: 1 };
    const both = { ...fpOnly, file: 'a.js', line: 1 };
    const l = ledger([mk('a', '2026-11-21', [RULE], [fpOnly, ...rows(100, 19)]), mk('b', '2026-11-22', [RULE], [locOnly]), mk('c', '2026-11-23', [RULE], [both])]);
    assert.equal(row(l).tp, 20);
  });
  it('control: distinct findings in different files still count separately (no over-merge)', () => {
    const at = (line, fingerprint) => ({ module: 'lint', rule: RULE, verdict: 'real', file: 'a.js', line, fingerprint });
    const l = ledger([mk('a', '2026-11-21', [RULE], [at(1, 'p'), ...rows(100, 12)]), mk('b', '2026-11-22', [RULE], [at(2, 'q'), ...rows(200, 12)])]);
    assert.equal(row(l).tp, 26);
  });
  it('a file that did not list the rule in its own apply adds no evidence to it', () => {
    const l = ledger([mk('a', '2026-11-21', [RULE], rows(0, 5)), mk('b', '2026-11-22', [], rows(100, 20))]);
    assert.equal(row(l).tp, 0);
    assert.equal(row(l).held.evidence.n, 5);
    assert.match(row(l).held.reason, /n=5 of the 20/);
  });
  it('an FP from a file that did not opt the rule in still drags the finding down, in either file order', () => {
    const real = rows(0, 30);
    const fps = real.map((v) => ({ ...v, verdict: 'false-positive' }));
    for (const [da, db] of [['2026-11-21', '2026-11-22'], ['2026-11-22', '2026-11-21']]) {
      const l = ledger([mk('a', da, [RULE], real), mk('b', db, [], fps)]);
      assert.equal(row(l).tp, 0);
      assert.equal(row(l).fp, 30);
      assert.deepEqual(l.judgedConflicts, [{ rule: RULE, n: 30 }]);
    }
  });
  it('control: a non-applier that agrees (real) adds no n beyond the applier\'s own findings', () => {
    const l = ledger([mk('a', '2026-11-21', [RULE], rows(0, 25)), mk('b', '2026-11-22', [], [...rows(0, 25), ...rows(500, 40)])]);
    assert.equal(row(l).tp, 25);
    assert.equal(row(l).fp, 0);
    assert.equal(l.judgedConflicts, undefined);
  });
  it('control: the same 25 findings count when both files opt the rule in', () => {
    const l = ledger([mk('a', '2026-11-21', [RULE], rows(0, 5)), mk('b', '2026-11-22', [RULE], rows(100, 20))]);
    assert.equal(row(l).tp, 25);
  });
  it('file order does not change the output', () => {
    const srcs = [mk('a', '2026-11-21', [RULE], rows(0, 12)), mk('b', '2026-11-22', [RULE], [...rows(100, 12), { module: 'lint', rule: RULE, verdict: 'false-positive', fingerprint: 'f0' }]), mk('c', '2026-11-22', [RULE], rows(200, 3))];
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
