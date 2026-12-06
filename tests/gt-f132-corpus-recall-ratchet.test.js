'use strict';
/** Control-pair verification for GT-F.132: per-module planted-bug recall beside precision ceilings. */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  STATUS, loadCorpusRecallSpec, collectNodegoatObservations,
  evaluateModuleRecall, ratchetRecallFloors, formatRecallTable, formatPrecisionRecallSummary,
} = require('../src/core/corpus-recall');
const { runCorpusRecallCheck } = require('../scripts/corpus-recall-check');

const ROOT = path.join(__dirname, '..');

describe('GT-F.132 — canonical corpus floors & live end-to-end recall', () => {
  const spec = loadCorpusRecallSpec();

  it('loads floors and precision ceilings from canonical reliability-corpus JSONs', () => {
    const rawLang = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'language-recall.json'), 'utf8'));
    const rawRw = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'real-world.json'), 'utf8'));
    for (const [lang, expected] of Object.entries(rawLang.languages)) {
      assert.equal(spec.languageFloors[lang].minDetected, expected.minCaught);
      assert.equal(spec.languageFloors[lang].maxFalsePositives, expected.maxFalsePositives);
    }
    const nodegoat = rawRw.repos.find((r) => r.name === 'NodeGoat');
    assert.equal(spec.realWorldSummary.nodegoatMinBlocking, nodegoat.minBlocking);
    assert.equal(spec.realWorldSummary.nodegoatJudgedPlanted, 19);
    assert.equal(spec.realWorldSummary.nodegoatRecallGaps, 1);
    assert.equal(Object.keys(spec.nodegoatFloors).length, 7);
  });

  it('live reliability-corpus/language-recall/ passes every module floor end-to-end', () => {
    const res = runCorpusRecallCheck();
    assert.equal(res.ok, true);
    assert.equal(res.languageEvaluation.passed, true);
    assert.equal(res.languageEvaluation.status, STATUS.PASSED);
    assert.equal(res.languageEvaluation.totals.measured, 4);
    assert.equal(res.languageEvaluation.totals.failed, 0);
    assert.ok(res.languageEvaluation.totals.detected >= 32);
    for (const row of res.languageEvaluation.rows) {
      assert.equal(row.status, STATUS.PASSED);
      assert.ok(row.detected >= row.floor, `${row.module} must meet floor`);
      assert.equal(row.recallPct, 100);
    }
    assert.equal(res.nodegoatEvaluation.status, STATUS.NOT_CHECKED);
    assert.equal(res.nodegoatEvaluation.passed, false);
    for (const row of res.nodegoatEvaluation.rows) assert.equal(row.status, STATUS.NOT_CHECKED);
  });
});

describe('GT-F.132 — control pairs: recall drop, FP rise, unrun module, ratchet', () => {
  const spec = loadCorpusRecallSpec();
  const passingObs = {
    go: { detected: 8, planted: 8, falsePositives: 0 },
    python: { detected: 9, planted: 9, falsePositives: 0 },
    java: { detected: 7, planted: 7, falsePositives: 0 },
    rust: { detected: 8, planted: 8, falsePositives: 0 },
  };

  it('planted recall drop below floor FAILS and names exact module and delta', () => {
    assert.equal(evaluateModuleRecall(spec.languageFloors, passingObs).passed, true);
    const dropped = evaluateModuleRecall(spec.languageFloors, {
      ...passingObs, go: { detected: 6, planted: 8, falsePositives: 0 },
    });
    assert.equal(dropped.passed, false);
    assert.equal(dropped.hasRegressions, true);
    assert.equal(dropped.status, STATUS.FAILED);
    const goRow = dropped.rows.find((r) => r.module === 'go');
    assert.equal(goRow.status, STATUS.FAILED);
    assert.equal(goRow.delta, -2);
    assert.match(goRow.reason, /go: recall dropped to 6\/8 \(75%\), below floor 8 \(delta -2\)/);
  });

  it('false positive rise above ceiling FAILS the same ratchet', () => {
    const noisy = evaluateModuleRecall(spec.languageFloors, {
      ...passingObs, python: { detected: 9, planted: 9, falsePositives: 2 },
    });
    assert.equal(noisy.passed, false);
    assert.match(noisy.failures[0], /python: 2 false positive\(s\) exceeded ceiling 0/);
  });

  it('missing or unrun module reports NOT CHECKED with reason and never passes silently', () => {
    const partial = { ...passingObs };
    delete partial.rust;
    const res = evaluateModuleRecall(spec.languageFloors, partial);
    assert.equal(res.passed, false);
    assert.equal(res.status, STATUS.NOT_CHECKED);
    const rustRow = res.rows.find((r) => r.module === 'rust');
    assert.equal(rustRow.status, STATUS.NOT_CHECKED);
    assert.match(rustRow.reason, /rust: module not executed/);
  });

  it('ratchetRecallFloors only raises minDetected and lowers maxFalsePositives', () => {
    const floors = { go: { module: 'go', minDetected: 7, maxFalsePositives: 2 } };
    const improved = ratchetRecallFloors(floors, { go: { detected: 9, planted: 10, falsePositives: 0 } });
    assert.equal(improved.go.minDetected, 9);
    assert.equal(improved.go.maxFalsePositives, 0);
    const regressed = ratchetRecallFloors(improved, { go: { detected: 5, planted: 10, falsePositives: 4 } });
    assert.equal(regressed.go.minDetected, 9);
    assert.equal(regressed.go.maxFalsePositives, 0);
  });

  it('collectNodegoatObservations enforces per-vuln blocking without folded findings', () => {
    const allBlocking = spec.plantedVulns
      .filter((v) => v.expect === 'blocks')
      .map((v) => ({ blocking: true, file: v.file, line: v.line, module: v.rules[0].module, rule: v.rules[0].rule }));
    assert.equal(evaluateModuleRecall(spec.nodegoatFloors, collectNodegoatObservations(spec.plantedVulns, allBlocking)).passed, true);
    const foldedOne = allBlocking.map((f, i) => (i === 0 ? { ...f, foldedInto: 'other:rule' } : f));
    const degraded = evaluateModuleRecall(spec.nodegoatFloors, collectNodegoatObservations(spec.plantedVulns, foldedOne));
    assert.equal(degraded.passed, false);
    assert.match(degraded.failures[0], /crossFileTaint: recall dropped to 2\/3/);
  });

  it('formatPrecisionRecallSummary renders precision ceilings and planted recall side by side', () => {
    const res = runCorpusRecallCheck();
    assert.match(formatRecallTable(res.languageEvaluation), /module\s+\| detected \| planted \| recall% \| floor \| status/);
    const summary = formatPrecisionRecallSummary(res.combinedEvaluation, res.realWorldSummary);
    assert.match(summary, /recall\s+\| floor \| fp\/ceiling \| precision-ceiling/);
    assert.match(summary, /go\s+\| 8\/8 \(100%\)\s+\| >=8\s+\| 0\/0\s+\| gin<=0\s+\| PASSED/);
    assert.match(summary, /python\s+\| 9\/9 \(100%\)\s+\| >=9\s+\| 0\/0\s+\| flask<=0\s+\| PASSED/);
    assert.match(summary, /NodeGoat floor: >=41 blocking, 19 judged planted \(1 gap\)/);
  });
});
