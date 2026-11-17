/**
 * feedback-redact: the safety net restates main's redactor, pass for pass.
 *
 * keepMainRedactions (website/app/lib/feedback-redact.js) holds the line "never keep what main
 * removes" by running main 466c9255's passes. A hand-kept list of those passes is how the card
 * pass was left out (review of a668d44e), so this reads main's own file instead: the copy in
 * tests/fixtures/feedback-redact/main-466c9255.js, held to main's git blob byte for byte.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { MAIN_PASSES, MAIN_PATTERNS } = require('../website/app/lib/feedback-redact');

const MAIN_FILE = path.join(__dirname, 'fixtures/feedback-redact/main-466c9255.js');
const HEAD_FILE = path.join(__dirname, '../website/app/lib/feedback-redact.js');
// `git rev-parse 466c9255:website/app/lib/feedback-redact.js`
const MAIN_BLOB = 'ee77a7f468cc0ddad248d097a5f13a4e2d6b07f1';
const main = fs.readFileSync(MAIN_FILE, 'utf8');

/** The source text of `const NAME = ...;` in main's file, up to the statement's end. */
function constText(name) {
  const at = main.indexOf(`const ${name} =`);
  assert.ok(at >= 0, `main declares ${name}`);
  const body = main.slice(at + `const ${name} =`.length);
  const end = body.startsWith(' [') ? body.indexOf('\n];') + 2 : body.indexOf(';\n');
  return body.slice(0, end).trim();
}

describe('feedback redaction: the safety net is main\'s redactor', () => {
  it('the copy of main is main\'s file, byte for byte', () => {
    const bytes = fs.readFileSync(MAIN_FILE);
    const blob = crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    assert.strictEqual(blob, MAIN_BLOB);
  });
  it('the net runs every pass main\'s redactFeedbackText runs, in its order', () => {
    const fn = main.slice(main.indexOf('function redactFeedbackText'));
    const body = fn.slice(fn.indexOf('for (const re of'), fn.indexOf("s = s.replace(/\\s+/g, ' ')"));
    const passes = body.split('\n').map((line) => (/\b(VENDOR_TOKEN_RES|[A-Z][A-Z_]*_RE|redactCardData)\b/.exec(line) || [])[1]).filter(Boolean);
    assert.ok(passes.length >= 6, `read ${passes.length} passes from main`);
    assert.deepStrictEqual(MAIN_PASSES.map(([name]) => name), passes);
  });
  it('each pattern the net uses is main\'s, character for character', () => {
    for (const [name, mine] of Object.entries(MAIN_PATTERNS)) {
      const theirs = new Function(`return ${constText(name)};`)();
      assert.deepStrictEqual([].concat(mine).map(String), [].concat(theirs).map(String), name);
    }
    const used = MAIN_PASSES.map(([name]) => name).filter((name) => name !== 'redactCardData');
    assert.deepStrictEqual(Object.keys(MAIN_PATTERNS).sort(), used.sort());
  });
  it('the card pass the net runs is main\'s: this file carries main\'s card block unchanged', () => {
    const start = main.indexOf('// Payment cards');
    const fn = main.indexOf('function redactFeedbackText');
    const block = main.slice(start, main.lastIndexOf('/**', fn));
    assert.ok(start >= 0 && block.includes('function redactCardData'));
    assert.ok(fs.readFileSync(HEAD_FILE, 'utf8').includes(block), 'the card block differs from main\'s');
  });
});
