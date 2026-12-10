'use strict';
// GT-C.13: each finding in the PR comment states its rule's judged precision
// (lower bound from the rule-standing stamp) or says "not measured".
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { precisionOf } = require('../src/core/rule-standing-report');
const { renderFindingsSection } = require('../scripts/post-scan-summary-comment');

const measured = { id: 'm:a', module: 'secrets', rule: 'a', severity: 'error', message: 'real hit', file: 'a.js', line: 3, standing: { state: 'proven', n: 212, fp: 2, bound: 0.9612, controlPair: true } };
const unmeasured = { id: 'm:b', module: 'lint', rule: 'zz-not-in-ledger-gtc13', severity: 'warning', message: 'meh', file: 'b.js', line: 1, standing: { state: 'unproven', n: 0, fp: 0, bound: null, controlPair: false } };

describe('GT-C.13 precisionOf', () => {
  it('measured rule shows its lower bound and judged count', () => {
    const p = precisionOf(measured);
    assert.strictEqual(p.measured, true);
    assert.strictEqual(p.label, 'precision ≥ 0.96 (n=212 judged)');
  });
  it('control: unmeasured rule says not measured, no number', () => {
    const p = precisionOf(unmeasured);
    assert.strictEqual(p.measured, false);
    assert.strictEqual(p.label, 'precision: not measured');
    assert.ok(!/\d/.test(p.label));
  });
  it('control: no stamp and unknown rule is not measured', () => {
    assert.strictEqual(precisionOf({ rule: 'zz-not-in-ledger-gtc13', module: 'x' }).label, 'precision: not measured');
    assert.strictEqual(precisionOf(null).label, 'precision: not measured');
  });
});

describe('GT-C.13 comment rendering', () => {
  it('each listed finding carries its precision line', () => {
    const out = renderFindingsSection([measured, unmeasured], 2).join('\n');
    assert.match(out, /real hit[^\n]*\n\s+_precision ≥ 0\.96 \(n=212 judged\)/);
    assert.match(out, /meh[^\n]*\n\s+_precision: not measured/);
  });
  it('budget: a capped section stays short and every listed finding is labelled', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ ...measured, id: `m:${i}`, message: `finding ${i}`, file: `f${i}.js` }));
    const out = renderFindingsSection(many.slice(0, 10), 40).join('\n');
    assert.ok(out.length < 6000, `section ${out.length} chars`);
    assert.strictEqual((out.match(/precision \u2265 0\.96/g) || []).length, 10);
  });
});
