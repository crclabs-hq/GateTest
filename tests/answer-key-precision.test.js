'use strict';

// scripts/answer-key-precision.js (ADR-034 stage 1): the label mapping and the
// scoring maths, on a tiny checked-in key with 3 TP, 2 TN, 1 FP, 1 FN (plus
// one CWE no rule maps to, which must read "not checked", never zero recall).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const S = require('../scripts/lib/answer-key-scoring');
const { findingsFromReport, scoreOne, parseArgs, formatResultsJson } = require('../scripts/answer-key-precision');
const { wilsonLowerBound, reconciledLowerBound } = require('../src/core/rule-standing');

const FIX = path.join(__dirname, 'fixtures', 'answer-key-mini');
const KEYS = path.join(__dirname, '..', 'reliability-corpus', 'answer-keys');
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const ds = { testDir: 'testcode', extension: '.java' };
const map = readJson(path.join(FIX, 'map.json'));
const findings = readJson(path.join(FIX, 'findings.json'));
const load = () => S.parseBenchmarkCsv(fs.readFileSync(path.join(FIX, 'expectedresults-mini.csv'), 'utf8'), ds);

describe('answer-key label mapping', () => {
  it('reads the Benchmark CSV: comments skipped, CWE and verdict taken from the row', () => {
    const { items, bad } = load();
    assert.equal(bad.length, 0);
    assert.equal(items.length, 8);
    assert.deepEqual(items[0], { id: 'BenchmarkTest00001', file: 'testcode/BenchmarkTest00001.java', category: 'sqli', cwe: '89', vulnerable: true });
    assert.equal(items[3].vulnerable, false);
  });

  it('reports a malformed row instead of dropping it silently', () => {
    const { items, bad } = S.parseBenchmarkCsv('a,b,maybe,89\nT1,sqli,true,89\n', ds);
    assert.equal(items.length, 1);
    assert.equal(bad.length, 1);
  });

  it('Juice Shop: the _correct file is safe, the others are still vulnerable, unmapped challenges are counted', () => {
    const { items, excluded } = S.juiceShopItems(
      ['dbSchemaChallenge_1.ts', 'dbSchemaChallenge_2_correct.ts', 'dbSchemaChallenge.info.yml', 'scoreBoardChallenge_1.ts'],
      { dbSchemaChallenge: '89' }, { testDir: 'data/static/codefixes' });
    assert.deepEqual(items.map((i) => [i.id, i.vulnerable]), [['dbSchemaChallenge_1', true], ['dbSchemaChallenge_2_correct', false]]);
    assert.deepEqual(excluded, { scoreBoardChallenge: 1 });
    assert.equal(S.relativeTo(items, 'data/static/codefixes')[0].file, 'dbSchemaChallenge_1.ts');
  });

  it('rule entries: exact id or trailing-star prefix; descendants of a CWE share its rules', () => {
    assert.equal(S.entryMatches('cookie-sec:*', 'cookie-sec:js-secure-false'), true);
    assert.equal(S.entryMatches('java:sql-concat', 'java:sql-concat-x'), false);
    assert.deepEqual([...S.cweScope('74', { 89: '74', 79: '74', 5: '89' })].sort(), ['5', '74', '79', '89']);
  });
});

describe('answer-key scoring maths (3 TP, 2 TN, 1 FP, 1 FN)', () => {
  const { items } = load();
  const out = S.scoreDataset(items, findings, map);

  it('counts TP/FP/FN/TN per rule', () => {
    const r = out.rules.find((x) => x.rule === 'java:sql-concat');
    assert.deepEqual([r.tp, r.fp, r.fn, r.tn], [3, 1, 1, 2]);
    assert.equal(r.precision, 0.75);
    assert.equal(r.recall, 0.75);
    assert.deepEqual(r.examples, { fp: ['testcode/BenchmarkTest00006.java'], fn: ['testcode/BenchmarkTest00007.java'] });
  });

  it('the precision lower bound is the reconciled bound that rule standing uses', () => {
    const r = out.rules.find((x) => x.rule === 'java:sql-concat');
    assert.equal(r.precisionLowerBound, Math.round(reconciledLowerBound(3, 4) * 10000) / 10000);
    assert.ok(r.precisionLowerBound <= Math.round(wilsonLowerBound(3, 4) * 10000) / 10000);
    assert.ok(r.precisionLowerBound < r.precision);
  });

  it('a rule that never fired has no precision, not a precision of zero or one', () => {
    const quiet = S.scoreDataset(items, [], map).rules[0];
    assert.equal(quiet.precision, null);
    assert.equal(quiet.precisionLowerBound, null);
    assert.equal(quiet.recall, 0);
  });

  it('a CWE with no mapped rule is not checked, and the totals say how many items that left out', () => {
    const cwe = out.cwes.find((c) => c.cwe === '328');
    assert.equal(cwe.status, 'not checked');
    assert.match(cwe.reason, /no GateTest rule maps to CWE-328/);
    const t = S.totals(out.cwes);
    assert.equal(t.notCheckedItems, 1);
    assert.equal(t.notCheckedVulnerable, 1);
    assert.deepEqual([t.tp, t.fp, t.fn, t.tn], [3, 1, 1, 2]);
  });

  it('a finding of a rule not mapped to the item CWE is unlabelled: neither TP nor FP', () => {
    assert.deepEqual(out.unlabelled, { 'java:sysout': 1 });
  });

  it('a rule outside the key language scope is not scored there', () => {
    const scoped = S.scoreDataset(items, findings, { ...map, cweRules: { 89: ['java:sql-concat', 'python:sql-concat'] } }, ['java:']);
    assert.deepEqual(scoped.rules.map((r) => r.rule), ['java:sql-concat']);
  });

  it('control pair: the positive control must fire, the quiet control must stay quiet', () => {
    const ok = S.checkControls({ positive: [{ file: 'testcode/BenchmarkTest00001.java', rule: 'java:sql-concat' }], quiet: [{ file: 'testcode/BenchmarkTest00005.java', rule: 'java:sql-concat' }] }, findings);
    assert.ok(ok.every((c) => c.ok));
    const bad = S.checkControls({ positive: [{ file: 'testcode/BenchmarkTest00007.java', rule: 'java:sql-concat' }], quiet: [{ file: 'testcode/BenchmarkTest00006.java', rule: 'java:sql-concat' }] }, findings);
    assert.deepEqual(bad.map((c) => c.ok), [false, false]);
  });
});

describe('answer-key runner: three states', () => {
  const dsDef = { id: 'mini', title: 'mini', kind: 'owasp-benchmark', url: 'x', sha: 'a'.repeat(40), license: 'GPL-2.0', labelFile: 'expectedresults-mini.csv', testDir: 'testcode', extension: '.java', scanRoot: '.', modules: ['java'], controls: { reach: [{ file: 'testcode/BenchmarkTest00004.java', rule: 'java:sysout' }] } };
  const ensure = () => ({ dir: FIX, reused: true });

  it('scores a fetched, scanned key', () => {
    const d = scoreOne(dsDef, map, { ensure, scan: () => ({ findings, modules: [] }) });
    assert.equal(d.status, 'scored');
    assert.equal(d.trusted, true);
    assert.equal(d.totals.tp, 3);
  });

  it('a failed reach control makes the numbers untrusted', () => {
    const d = scoreOne(dsDef, map, { ensure, scan: () => ({ findings: [], modules: [] }) });
    assert.equal(d.status, 'scored-untrusted');
  });

  it('a fetch failure is NOT CHECKED with its reason, never a score', () => {
    const d = scoreOne(dsDef, map, { ensure: () => { throw new Error('checksum mismatch for LICENSE'); }, scan: () => { throw new Error('must not run'); } });
    assert.equal(d.status, 'not checked');
    assert.match(d.reason, /checksum mismatch/);
  });

  it('a scan failure is NOT CHECKED with its reason', () => {
    const d = scoreOne(dsDef, map, { ensure, scan: () => { throw new Error('the scan wrote no report'); } });
    assert.equal(d.status, 'not checked');
  });

  it('reads findings from a report: failed checks with a file only, relative to the scan root', () => {
    const report = { results: [{ checks: [
      { name: 'java:sql-concat:src/A.java:3', file: '/p/src/A.java', passed: false },
      { name: 'java:sysout:src/A.java:4', file: 'src/A.java', passed: true },
      { name: 'security:sql-injection-scan', file: null, passed: false },
    ] }] };
    assert.deepEqual(findingsFromReport(report, '/p'), [{ file: 'src/A.java', rule: 'java:sql-concat' }]);
  });

  it('--write-verdicts is refused, not silently ignored', () => {
    assert.throws(() => parseArgs(['--write-verdicts']), /reserved and not implemented/);
  });

  it('formatResultsJson round-trips identically and keeps one line per CWE/rule entry', () => {
    const sample = {
      schema: 1,
      date: '2026-11-25',
      datasets: [{
        id: 'mini',
        controls: [{ kind: 'reach', ok: true }],
        cwes: [{ cwe: '89', tp: 3, fp: 1 }, { cwe: '79', tp: 0, fp: 0 }],
        rules: [{ rule: 'java:sql-concat', tp: 3, fp: 1 }],
      }],
    };
    const text = formatResultsJson(sample);
    assert.deepEqual(JSON.parse(text), sample);
    assert.ok(text.split('\n').length < 25);
  });
});

describe('answer-key manifests (the one definition)', () => {
  const manifest = readJson(path.join(KEYS, 'datasets.json'));
  const real = readJson(path.join(KEYS, 'map.json'));

  it('every dataset is pinned by a full commit SHA, sha256 file checksums and a licence line', () => {
    assert.ok(manifest.datasets.length >= 3);
    for (const d of manifest.datasets) {
      assert.match(d.sha, /^[0-9a-f]{40}$/, d.id);
      assert.ok(d.license && d.licenseMatch && d.licenseNote, d.id);
      assert.ok(d.files.LICENSE, `${d.id} pins its LICENSE`);
      for (const sum of Object.values(d.files)) assert.match(sum, /^[0-9a-f]{64}$/, d.id);
      assert.ok(d.files[d.labelFile], `${d.id} pins its label file`);
      assert.ok(d.controls && d.controls.reach && d.controls.reach.length, `${d.id} has a reach control`);
      assert.ok(d.ruleScope && d.ruleScope.length, `${d.id} names its rule scope`);
    }
  });

  it('the mapping is well formed: numeric CWEs, rule ids shaped module:rule, parents resolve', () => {
    for (const [cwe, rules] of Object.entries(real.cweRules)) {
      assert.match(cwe, /^\d+$/);
      for (const r of rules) assert.match(r, /^[A-Za-z-]+(?::\S|$)/, r); // a bare id is a module whose one rule carries its name (`secrets`)
    }
    for (const [child, parent] of Object.entries(real.cweParents)) assert.ok(real.cweNames[child] && real.cweNames[parent], `${child}->${parent}`);
    for (const cwe of Object.values(real.juiceShopChallengeCwe).filter((v) => /^\d+$/.test(v))) assert.ok(real.cweNames[cwe], `CWE-${cwe} has a name`);
  });
});
