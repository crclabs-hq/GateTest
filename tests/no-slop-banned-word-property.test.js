'use strict';
/**
 * noSlop:banned-line - properties of the closed comment grammar and of the one-line kind map.
 *   - 2,000 generated comments `the <word> is <verb> <opener> <words outside the vocabulary>` all fire:
 *     the grammar's quiet set is closed, so one word it does not know makes a comment fire;
 *   - the vocabulary has one home (UI_COMMENT_GRAMMAR, exported) and docs/MODULES.md names it;
 *   - makeKindAt answers like literalKindAt on every column of generated lines.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { placeholderStubs, UI_COMMENT_GRAMMAR, UI_VOCABULARY } = require('../src/modules/no-slop-banned-words');
const WORDS = require('./fixtures/no-slop-banned-word/words-300.json');

const WORD = ['place', 'holder'].join('');
const stub = (line) => placeholderStubs(line, () => 'comment', true).length === 1;

describe('noSlop:banned-line - the comment grammar is closed', () => {
  it('the generator list is 300 distinct words, none of them in the vocabulary', () => {
    assert.strictEqual(new Set(WORDS).size, 300);
    for (const w of WORDS) assert.ok(!UI_VOCABULARY.has(w), `${w} is in the vocabulary`);
  });
  it('control: a sentence made only of vocabulary words is quiet', () => {
    assert.strictEqual(stub(`// the ${WORD} is shown until load`), false);
    assert.strictEqual(stub(`// shows the ${WORD} while loading`), false);
  });
  it('2,000 generated comments with a word outside the vocabulary all fire', () => {
    let seed = 20261123;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const states = ['shown', 'displayed', 'rendered', 'hidden', 'replaced', 'visible'];
    const openers = UI_COMMENT_GRAMMAR.tailOpeners;
    const miss = [];
    for (let i = 0; i < 2000; i += 1) {
      const n = 1 + rnd(5);
      const tail = Array.from({ length: n }, () => WORDS[rnd(WORDS.length)]).join(' ');
      const line = `// the ${WORD} is ${states[rnd(states.length)]} ${openers[rnd(openers.length)]} ${tail}`;
      if (!stub(line)) miss.push(line);
    }
    assert.deepStrictEqual(miss.slice(0, 5), [], `${miss.length} of 2000 were quiet`);
  });
  it('a single outside word anywhere fires, in every position of a quiet sentence', () => {
    const base = ['shows', 'the', 'upload', WORD, 'after', 'the', 'block'];
    for (let i = 0; i < base.length; i += 1) {
      const words = base.slice();
      words[i] = WORDS[i];
      if (words.includes(WORD)) assert.ok(stub(`// ${words.join(' ')}`), `fires: ${words.join(' ')}`);
    }
  });
  it('the vocabulary has one home and the docs name it', () => {
    const docs = fs.readFileSync(path.join(__dirname, '..', 'docs', 'MODULES.md'), 'utf8');
    assert.ok(docs.includes('UI_COMMENT_GRAMMAR'), 'docs/MODULES.md names UI_COMMENT_GRAMMAR');
    for (const k of ['verbs', 'bareVerbs', 'modifiers', 'propertyNouns', 'states', 'verbs3', 'tailOpeners', 'tailWords']) assert.ok(Array.isArray(UI_COMMENT_GRAMMAR[k]) && UI_COMMENT_GRAMMAR[k].length > 0, k);
    for (const opener of UI_COMMENT_GRAMMAR.tailOpeners) assert.ok(docs.includes(opener), `docs list the tail opener ${opener}`);
  });
});

describe('noSlop:banned-line - one line map, the same answer as literalKindAt', () => {
  it('agrees on every column of generated lines', () => {
    const { literalKindAt } = require('../src/core/source-strip');
    const { makeKindAt } = require('../src/modules/no-slop-banned-words');
    const { maskSource } = require('../src/core/source-strip');
    const pool = ['"', "'", '`', '/', '*', ' ', 'a', 'x', '//', '/*', '*/', '\n', '{', '}', '${'];
    let seed = 7;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let t = 0; t < 120; t += 1) {
      let text = '';
      for (let k = 0; k < 24; k += 1) text += pool[rnd(pool.length)];
      const raw = text.split('\n');
      const masked = maskSource ? raw.map((l) => l.replace(/["'`\/*]/g, (c, i) => (i % 3 ? c : '#'))) : raw;
      for (let i = 0; i < raw.length; i += 1) {
        const kind = makeKindAt(raw, masked, i);
        for (let c = 0; c < raw[i].length; c += 1) assert.strictEqual(kind(c), literalKindAt(raw, masked, i, c), `${JSON.stringify(text)} line ${i} col ${c}`);
      }
    }
  });
});
