'use strict';
/**
 * noSlop:banned-line - the stand-in word in a COMMENT. The quiet set is closed: a comment is quiet only when the
 * whole of it is a sentence of the UI grammar (UI_COMMENT_GRAMMAR in src/modules/no-slop-banned-words.js) and no
 * hard stub signal or unfinished-work token is present; everything else fires.
 *   - comment-stubs.json: realistic stub comments (the reviews' hand tables and generated rows), all FIRE;
 *   - att-rows.json: 164 single-clause stub comments with no listed token (the fifth review), all FIRE;
 *   - comment-terms.json: the quiet twins, forms that are inside the grammar.
 * Each table is one git repo and one module run (tests/helpers/no-slop-scan.js).
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert');
const { doc, scanFiles } = require('./helpers/no-slop-scan');
const COMMENT_STUBS = require('./fixtures/no-slop-banned-word/comment-stubs.json');
const COMMENT_TERMS = require('./fixtures/no-slop-banned-word/comment-terms.json');
const ATT_ROWS = require('./fixtures/no-slop-banned-word/att-rows.json');
// The review-6 hand table: 237 in-vocabulary sentences, each with its expected outcome. The quiet ones all carry a
// temporal loading / empty-state tail (shown while loading, shown when the list is empty); every sentence that
// shows or keeps content with no such tail fires.
const HAND_ROWS = require('./fixtures/no-slop-banned-word/hand-rows.json');

// Lines the gate reads as stand-ins that are legitimate prose: they fire too (they fire on main), and are listed
// here so the cost of the closed grammar is a test, not a surprise.
const FIRES_AGAIN = [
  doc('An interpolation placeholder is a slot for text, not text: `{name}`, `%s`, `{0}`.'),
  doc('a placeholder is missing, duplicated, altered or unknown. A file is never'),
  doc('example. A placeholder word merely occurring inside a random body is not one.'),
  '// the placeholder attribute is not announced by screen readers\nexport const a = 1;\n',
  '/** Shows an upload placeholder after the block at `position` (default: the caret block). */\nexport const a = 1;\n',
  '/** Replaces the placeholder with `markdown`, as blocks after its block. Empty markdown cancels it. */\nexport const a = 1;\n',
  doc('lone symbol, an interpolation placeholder (`{name}`, `%s`), a file extension from a short'),
  doc("neutralised span becomes a placeholder carrying the block's nonce and an"),
  doc('Placeholders are recognised only in a recognised placeholder FORM: the whole', 'body is mask characters, or placeholder words, or an exact published'),
];
// The five rows the review called genuinely ambiguous: the grammar fires on all of them (a word outside the
// vocabulary: when / feature / off, caution, care, expected, warning).
const AMBIGUOUS = [
  '// the placeholder is shown when the feature is off',
  '// the placeholder is shown with caution',
  '// the placeholder is shown with care',
  '// the placeholder is shown as expected',
  '// the placeholder is shown as a warning',
];

const cases = [
  ...COMMENT_STUBS.map(([ext, text], i) => [`stub${i}/c.${ext}`, `${text}\n`, 'fires']),
  ...ATT_ROWS.map(([ext, text], i) => [`att${i}/c.${ext}`, `${text}\n`, 'fires']),
  ...HAND_ROWS.map(([ext, text, want], i) => [`hand${i}/c.${ext}`, `${text}\n`, want]),
  ...COMMENT_TERMS.map(([ext, text], i) => [`term${i}/c.${ext}`, text, 'quiet']),
  ...FIRES_AGAIN.map((text, i) => [`again${i}/c.js`, text, 'fires']),
  ...AMBIGUOUS.map((text, i) => [`amb${i}/c.js`, `${text}\n`, 'fires']),
];
let found;
before(async () => { found = await scanFiles(cases.map(([key, text]) => [key, text])); });

describe('noSlop:banned-line - placeholder in comments: the quiet set is closed', () => {
  cases.forEach(([key, text, want], i) => it(`${want} ${i + 1}: ${text.trim().split('\n').find((l) => /placeholder/i.test(l)).trim().slice(0, 70)}`, () => {
    const f = found.get(key);
    if (want === 'fires') assert.ok(f.length >= 1, `fires for ${JSON.stringify(text)}`);
    else assert.deepStrictEqual(f.map((c) => c.message), [], `quiet for ${JSON.stringify(text)}`);
  }));
  it('the tables are the size the reviews wrote', () => {
    assert.ok(ATT_ROWS.length >= 164, `${ATT_ROWS.length} att rows`);
    assert.ok(COMMENT_STUBS.length >= 300, `${COMMENT_STUBS.length} stub rows`);
    assert.ok(COMMENT_TERMS.length >= 15, `${COMMENT_TERMS.length} quiet twins`);
    assert.strictEqual(HAND_ROWS.length, 237);
    assert.ok(HAND_ROWS.every(([, text, want]) => want === 'fires' || /\b(?:until|while|when|after|before|during)\b/.test(text)), 'a quiet hand row has a temporal tail');
  });
});
