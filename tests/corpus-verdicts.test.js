'use strict';

// GT-F.11: per-finding verdicts on the corpus. The planted control is a fixture
// corpus with one judged finding (passes) and one unjudged finding (fails and
// names it). Everything runs on hand-built findings, no clone.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const lib = require('../scripts/corpus-verdicts');
const { verdictFindings } = require('../scripts/real-world-precision');
const { fingerprint } = require('../src/core/baseline');
const manifest = require(path.join(__dirname, '..', 'reliability-corpus', 'real-world.json'));

// A finding as findingsFromReport shapes it.
const finding = (module, rule, file, line, extra = {}) => ({
  module, rule, file, line, confidence: 1, blocking: true, foldedInto: null, ...extra,
});
const entry = (f, verdict, extra = {}) => ({
  repo: 'r', module: f.module, rule: f.rule, file: f.file, line: f.line,
  fingerprint: fingerprint(f.module, f.rule, f.file), verdict, reason: 'read the line',
  checkedOn: '2026-10-29', ...(verdict === 'false-positive' ? { fixRef: 'GT-x' } : {}), ...extra,
});
const SHA = 'a'.repeat(40);
const repo = { name: 'r', sha: SHA, maxBlocking: 2 };
const docOf = (entries) => ({ repos: { r: { sha: SHA, judgedOn: '2026-10-29' } }, verdicts: entries });
const gate = (found, entries, extra = {}) => lib.judgeForGate({ repo, found, doc: docOf(entries), ...extra });

describe('planted control: one judged finding, one unjudged finding', () => {
  const judged = finding('python', 'python:exec', 'src/b.py', 20);
  const unjudged = finding('python', 'python:eval', 'src/c.py', 5);

  it('the judged finding alone PASSES (control)', () => {
    const r = gate([judged], [entry(judged, 'false-positive')]);
    assert.deepEqual(r.failures, []);
    assert.equal(r.judged.counts.falsePositive, 1);
  });

  it('adding the unjudged finding FAILS and names it', () => {
    const r = gate([judged, unjudged], [entry(judged, 'false-positive')]);
    assert.equal(r.failures.length, 1);
    assert.match(r.failures[0], /1 blocking finding\(s\) with no verdict.*python python:eval src\/c\.py:5/);
    assert.doesNotMatch(r.failures[0], /python:exec/);
  });

  it('a judged false positive stays counted as a false positive on a second run', () => {
    for (let run = 0; run < 2; run += 1) {
      const r = gate([judged], [entry(judged, 'false-positive')]);
      assert.match(r.line, /1 known false-positive/);
    }
  });
});

describe('the other two differences', () => {
  const a = finding('secrets', 'secrets:a', 'src/a.js', 10);
  const b = finding('python', 'python:exec', 'src/b.py', 20);
  it('a real entry no longer found FAILS (lost detection)', () => {
    assert.match(gate([b], [entry(a, 'real'), entry(b, 'false-positive')]).failures.join(), /judged real are no longer detected/);
  });
  it('a false-positive entry no longer found FAILS (fixed, delete it)', () => {
    assert.match(gate([a], [entry(a, 'real'), entry(b, 'false-positive')]).failures.join(), /no longer reported - fixed/);
  });
  it('a same-count swap fails twice, which a count ceiling would pass', () => {
    const c = finding('python', 'python:eval', 'src/c.py', 5);
    assert.equal(gate([a, c], [entry(a, 'real'), entry(b, 'false-positive')]).failures.length, 2);
  });
  it('an environment entry passes present or absent', () => {
    const env = finding('x', 'x:env', 'e.js', 1);
    assert.deepEqual(gate([a, env], [entry(a, 'real'), entry(env, 'environment')]).failures, []);
    assert.deepEqual(gate([a], [entry(a, 'real'), entry(env, 'environment')]).failures, []);
  });
  it('verdicts judged at a different sha FAIL (re-triage)', () => {
    const r = lib.judgeForGate({ repo: { ...repo, sha: 'b'.repeat(40) }, found: [a], doc: docOf([entry(a, 'real')]) });
    assert.match(r.failures.join(), /re-triage/);
  });
});

describe('identity is the engine fingerprint over the rule identity', () => {
  it('survives a line shift (control: another file is another finding)', () => {
    const before = finding('python', 'python:exec', 'src/b.py', 20);
    assert.deepEqual(gate([finding('python', 'python:exec', 'src/b.py', 23)], [entry(before, 'real')]).failures, []);
    assert.equal(gate([finding('python', 'python:exec', 'src/o.py', 20)], [entry(before, 'real')]).failures.length, 2);
  });
  it('pairs several findings of one rule in one file, even when every line shifts', () => {
    const lines = [70, 92, 111];
    const entries = lines.map((l) => entry(finding('ci', 'ci:pin', 'CI.yml', l), 'real'));
    assert.deepEqual(gate(lines.map((l) => finding('ci', 'ci:pin', 'CI.yml', l + 4)), entries).failures, []);
    assert.equal(gate(lines.map((l) => finding('ci', 'ci:pin', 'CI.yml', l)).concat(finding('ci', 'ci:pin', 'CI.yml', 300)), entries).failures.length, 1);
  });
});

describe('uncovered repos: reported, never a silent pass', () => {
  const f = finding('python', 'python:exec', 'src/b.py', 20);
  it('prints not covered with the unjudged count and leaves the ceiling to gate', () => {
    const r = lib.judgeForGate({ repo, found: [f], doc: { repos: {}, verdicts: [] } });
    assert.equal(r.covered, false);
    assert.deepEqual(r.failures, []);
    assert.match(r.line, /not covered - 1 blocking finding\(s\) unjudged/);
  });
  it('--require-verdicts turns it into a failure (control)', () => {
    const r = lib.judgeForGate({ repo, found: [f], doc: { repos: {}, verdicts: [] }, requireVerdicts: true });
    assert.match(r.failures.join(), /no verdict coverage/);
  });
});

describe('verdictFindings - only rule evidence in the blocking count', () => {
  it('drops soft, folded, live and environment findings; null stays null', () => {
    const keep = finding('python', 'python:exec', 'a.py', 1);
    const out = verdictFindings([
      keep,
      finding('python', 'python:exec', 'b.py', 2, { blocking: false }),
      finding('python', 'python:exec', 'c.py', 3, { foldedInto: 'x:y' }),
      finding('security', 'security:npm-audit:lodash', null, null),
      finding('unitTests', 'unit-tests:run', null, null),
    ]);
    assert.deepEqual(out, [keep]);
    assert.equal(verdictFindings(null), null);
  });
});

describe('verdicts.json', () => {
  const doc = lib.loadVerdicts();
  it('is sound against real-world.json', () => {
    assert.deepEqual(lib.validateVerdicts(doc, manifest), []);
  });
  it('validation rejects bad entries (negative controls)', () => {
    const f = finding('python', 'python:exec', 'a.py', 1);
    const m = { repos: [{ name: 'r' }] };
    const bad = (e) => lib.validateVerdicts({ repos: { r: { sha: SHA } }, verdicts: [e] }, m).join();
    assert.deepEqual(lib.validateVerdicts({ repos: { r: { sha: SHA } }, verdicts: [entry(f, 'real')] }, m), []);
    assert.match(bad(entry(f, 'false-positive', { fixRef: '' })), /needs a fixRef/);
    assert.match(bad(entry(f, 'maybe')), /verdict must be one of/);
    assert.match(bad(entry(f, 'real', { reason: 'TODO' })), /still a TODO/);
    assert.match(bad(entry(f, 'real', { repo: 'nope' })), /not in real-world\.json/);
    assert.match(lib.validateVerdicts({ repos: {}, verdicts: [entry(f, 'real')] }, m).join(), /no coverage record/);
  });
  it('triage entries carry a null verdict, so a TODO cannot ship', () => {
    const f = finding('python', 'python:exec', 'a.py', 1);
    const [t] = lib.triageEntries('r', [f], '2026-10-29');
    assert.equal(t.verdict, null);
    assert.ok(lib.validateVerdicts({ repos: { r: { sha: SHA } }, verdicts: [t] }, { repos: [{ name: 'r' }] }).length > 0);
  });
});
