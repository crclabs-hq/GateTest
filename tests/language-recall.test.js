'use strict';
/**
 * Language recall — the Fifty, move 11.
 *
 * The Go, Python, Java and Rust rules are held to planted bugs from public
 * write-ups (reliability-corpus/language-recall/), each beside the quiet
 * idiom it resembles. This file is the gate on that measurement:
 *
 *   - the corpus is well formed (five or more cases per language, every case
 *     cites its write-up, every marker names a real rule or says why no line
 *     rule can see the bug);
 *   - the floors in reliability-corpus/language-recall.json hold. On the
 *     engine before 2026-10-15 they FAIL: Go caught 3 of 8 with 5 false
 *     positives, Python 3 of 9 with 5, Java 1 of 7 with 1, Rust 3 of 8 with 3;
 *   - website/app/data/language-recall.json equals a fresh measurement, so
 *     /precision never shows a number the engine no longer produces.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const recall = require('../src/core/reliability/language-recall');
const lib = require('../website/app/lib/language-recall');
const { LANGUAGE_SPECS } = require('../src/core/universal-checker');
const { buildDocument } = require('../scripts/language-recall');

const FLOORS = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'language-recall.json'), 'utf8')).languages;
const PUBLISHED = JSON.parse(fs.readFileSync(path.join(ROOT, 'website', 'app', 'data', 'language-recall.json'), 'utf8'));
const cases = recall.loadCases();
const measured = recall.measureLanguageRecall();

describe('language-recall corpus — shape', () => {
  it('every measured language has at least five cases', () => {
    for (const language of recall.MEASURED_LANGUAGES) {
      const n = cases.filter((c) => c.language === language).length;
      assert.ok(n >= 5, `${language} has ${n} case(s)`);
    }
  });

  it('every marker names a rule the language has, unless the case says no line rule can see it', () => {
    for (const c of cases) {
      const names = new Set(LANGUAGE_SPECS[c.language].patterns.map((p) => p.name));
      for (const e of c.expectations) {
        if (names.has(e.rule)) continue;
        assert.ok(c.meta.lineRuleLimit, `${c.id}: "${e.rule}" is not a ${c.language} rule and the case has no lineRuleLimit — a typo would read as a miss`);
      }
    }
  });

  it('every case cites an https write-up and names its quiet idiom', () => {
    for (const c of cases) {
      assert.match(c.meta.source.url, /^https:\/\//, c.id);
      assert.ok(c.meta.quietIdiom.length > 10, c.id);
    }
  });
});

describe('language-recall — the floors hold (red on the pre-2026-10-15 engine)', () => {
  it('caught ≥ minCaught and false positives ≤ maxFalsePositives for every language', () => {
    assert.deepEqual(recall.checkFloors(measured, FLOORS), []);
  });

  it('every bug a line rule can see is caught; only the declared line-rule limits miss', () => {
    for (const l of measured) {
      for (const r of l.caseRows) {
        if (r.caught < r.expected) assert.ok(r.lineRuleLimit, `${r.id} missed ${r.missedRules.join(', ')} with no lineRuleLimit`);
      }
    }
  });
});

describe('language-recall — the published table is the measurement', () => {
  it('website/app/data/language-recall.json equals a fresh run (regenerate with --write-json)', () => {
    assert.deepEqual(PUBLISHED.languages, measured,
      'run: node scripts/language-recall.js --write-json website/app/data/language-recall.json');
  });

  it('the published document validates and renders as measured', () => {
    assert.deepEqual(lib.validateLanguageRecall(PUBLISHED), []);
    assert.equal(lib.buildLanguageTable(PUBLISHED).state, 'measured');
  });

  it('the script builds the same document shape the page validates', () => {
    assert.deepEqual(lib.validateLanguageRecall(buildDocument(measured, new Date('2026-10-15T00:00:00Z'))), []);
  });
});

describe('language-recall — expectation markers', () => {
  it('a marker applies to the next non-blank line, and may name several rules', () => {
    const text = 'a\n// gatetest-expect: one\n\n  bad()\n# gatetest-expect: two, three\nworse()\n';
    assert.deepEqual(recall.parseExpectations(text), [
      { rule: 'one', line: 4 }, { rule: 'two', line: 6 }, { rule: 'three', line: 6 },
    ]);
  });

  it('a marker with nothing after it throws instead of measuring nothing', () => {
    assert.throws(() => recall.parseExpectations('x\n// gatetest-expect: one\n\n'), /no line after it/);
  });

  it('a marker naming something that is not a rule name throws', () => {
    assert.throws(() => recall.parseExpectations('// gatetest-expect: Not A Rule\nx\n'), /not a rule name/);
  });
});

describe('language-recall — case.json validation', () => {
  const good = { title: 't', source: { title: 's', url: 'https://example.org/x' }, bad: ['bad.go'], quiet: ['quiet.go'], quietIdiom: 'the safe form' };
  it('a complete case is valid', () => assert.deepEqual(recall.validateCaseMeta(good), []));
  it('a missing source, an http url, an empty quiet list and a bad cwe are each named', () => {
    const errors = recall.validateCaseMeta({ ...good, source: { title: 's', url: 'http://x' }, quiet: [], cwe: 'cwe89' });
    assert.equal(errors.length, 3, errors.join('; '));
  });
});

describe('language-recall — floors only ratchet one way', () => {
  const run = [{ language: 'go', caught: 5, expected: 8, falsePositives: 2 }];
  it('a run below the floor or above the ceiling is reported', () => {
    const problems = recall.checkFloors(run, { go: { minCaught: 6, maxFalsePositives: 1 } });
    assert.equal(problems.length, 2);
  });
  it('a language with no floor is a problem, not a pass', () => {
    assert.match(recall.checkFloors(run, {})[0], /no minCaught/);
  });
  it('ratchet raises a floor and lowers a ceiling, never the reverse', () => {
    assert.deepEqual(recall.ratchetFloors(run, { go: { minCaught: 7, maxFalsePositives: 4 } }).go, { minCaught: 7, maxFalsePositives: 2 });
    assert.deepEqual(recall.ratchetFloors(run, { go: { minCaught: 3, maxFalsePositives: 0 } }).go, { minCaught: 5, maxFalsePositives: 0 });
  });
});

describe('language-recall — the page never renders an unreadable document as numbers', () => {
  it('a broken document is not-measured with a reason', () => {
    const t = lib.buildLanguageTable({ schemaVersion: 1, generatedAt: 'nope', languages: [] });
    assert.equal(t.state, 'not-measured');
    assert.match(t.reason, /could not be read/);
  });
  it('precision is null when nothing fired — zero findings is no evidence, not 100%', () => {
    assert.equal(lib.percent(0, 0), null);
    assert.equal(lib.percent(6, 7), '86%');
  });
  it('a miss carries its write-up and, when it has one, why a line rule cannot see it', () => {
    const withMiss = structuredClone(PUBLISHED);
    const firstLang = withMiss.languages[0];
    firstLang.caught = Math.max(0, firstLang.caught - 1);
    firstLang.caseRows[0].caught = 0;
    firstLang.caseRows[0].missedRules = ['synthetic-rule'];
    firstLang.caseRows[0].lineRuleLimit = 'Cross-file ownership cannot be checked on a single line.';
    const t = lib.buildLanguageTable(withMiss);
    const misses = t.rows.flatMap((r) => r.misses);
    assert.equal(misses.length, 1);
    assert.match(misses[0].source.url, /^https:\/\//);
    assert.equal(misses[0].why, 'Cross-file ownership cannot be checked on a single line.');
    const live = lib.buildLanguageTable(PUBLISHED);
    for (const m of live.rows.flatMap((r) => r.misses)) assert.match(m.source.url, /^https:\/\//);
  });
});
