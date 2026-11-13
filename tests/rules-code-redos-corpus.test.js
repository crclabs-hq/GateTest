'use strict';
// The redos rule must agree with the MEASURED backtracking verdict of every regex in the table
// (tests/helpers/redos-corpus-table.js; re-measure it with `node tests/helpers/redos-corpus-table.js`).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const table = [...require('./helpers/redos-corpus-table'), ...require('./helpers/redos-corpus-review.json')];
const { analyzeRegex } = require('../src/core/regex-ambiguity');

const EXPECT = { exponential: 'exponential', quadratic: 'polynomial', linear: null };

describe('redos rule agrees with the measured corpus', () => {
  for (const c of table) {
    it(`${c.verdict.padEnd(11)} ${c.re.slice(0, 70)}`, () => {
      const a = analyzeRegex(c.re, c.flags);
      assert.strictEqual(a.kind, EXPECT[c.verdict], JSON.stringify(a));
      assert.strictEqual(a.uncertain, c.uncertain === true, JSON.stringify(a));
    });
  }
});

describe('redos analysis limits', () => {
  it('a very deep pattern is unknown (not checked), never a throw or a pass', () => {
    for (const depth of [200, 3300, 10000]) {
      const a = analyzeRegex(`${'('.repeat(depth)}a${')'.repeat(depth)}`);
      assert.strictEqual(a.kind, null);
      assert.strictEqual(a.unknown, true);
    }
  });

  it('a long or very wide pattern is unknown and fast', () => {
    const t = Date.now();
    assert.strictEqual(analyzeRegex('a'.repeat(100000)).unknown, true);
    const wide = `(?:${Array.from({ length: 2000 }, (_, i) => `x${i}y`).join('|')})*z`;
    assert.strictEqual(analyzeRegex(wide).unknown, true);
    assert.ok(Date.now() - t < 1000, `${Date.now() - t} ms`);
  });

  it('text that is not a regex is nothing to check, not unknown', () => {
    for (const s of ['(', '[', 'a{', '(?<', '\\']) { const { steps, ...rest } = analyzeRegex(s); assert.ok(steps >= 0); assert.deepStrictEqual(rest, { kind: null, shape: null, uncertain: false, unknown: false }); }
  });

  it('an unmodelled lookaround guarding the repeat makes the finding uncertain, not an error', () => {
    const a = analyzeRegex('^(?<n>bc)(a|(?!\\k<n>)\\w)+$');
    assert.strictEqual(a.kind, 'exponential');
    assert.strictEqual(a.uncertain, true);
    assert.strictEqual(analyzeRegex('^(a|\\w)+$').uncertain, false);
  });

  it('a modelled negative lookahead removes the overlap it excludes', () => {
    // `(?!a)\w` can never take an `a`, so the two branches no longer share characters
    assert.strictEqual(analyzeRegex('^(a|(?!a)\\w)+$').kind, null);
    assert.strictEqual(analyzeRegex('^(a|\\w)+$').kind, 'exponential');
  });
});
