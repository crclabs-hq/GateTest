'use strict';
/**
 * noSlop:banned-line - the tail of a stand-in comment must say the stand-in is TEMPORARY (review 7). A stand-in
 * that persists once the data has arrived (shown after load, kept when loaded) is shipped stand-in content and
 * FIRES; until / during / before + words, or when / while + an empty / loading state, is a UI description and
 * stays quiet. A bare imperative `hide` fires like a bare replace or clear; the third person "hides ... when
 * loaded" is the description of a stand-in going away and stays quiet. Rows: tests/fixtures/no-slop-banned-word/
 * tail-rows.json (the review-7 rows, 30 + 30 own rows around the boundary, the 27 hand rows, 2 holdout lines).
 * One git repo and one module run (tests/helpers/no-slop-scan.js).
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert');
const { scanFiles } = require('./helpers/no-slop-scan');
const ROWS = require('./fixtures/no-slop-banned-word/tail-rows.json');

const cases = [
  ...ROWS.fire.map((t) => [t, 'fires']),
  ...ROWS.own_fire.map((t) => [t, 'fires']),
  ...ROWS.own_quiet.map((t) => [t, 'quiet']),
  ...ROWS.hand_quiet.map((t) => [t, 'quiet']),
  ...ROWS.holdout_quiet.map((t) => [t, 'quiet']),
];
let found;
before(async () => { found = await scanFiles(cases.map(([t], i) => [`tail${i}/c.js`, `${t}\nexport const a = 1;\n`])); });

describe('noSlop:banned-line - a stand-in comment is quiet only with a temporary tail', () => {
  it('has the rows it claims', () => {
    assert.strictEqual(ROWS.own_fire.length, 30);
    assert.strictEqual(ROWS.own_quiet.length, 30);
    assert.strictEqual(ROWS.hand_quiet.length, 27);
    assert.ok(ROWS.fire.length >= 20);
  });
  cases.forEach(([text, want], i) => {
    it(`${want} ${i}: ${text}`, () => {
      const n = found.get(`tail${i}/c.js`).length;
      if (want === 'fires') assert.ok(n > 0, `quiet for ${JSON.stringify(text)}`);
      else assert.strictEqual(n, 0, `fires for ${JSON.stringify(text)}`);
    });
  });
});
