'use strict';
// =============================================================================
// findFunctions' method-shorthand scan is linear in whitespace runs
// =============================================================================
// src/core/js-functions.js `methodRe` started a scan at every `;{},` and every
// newline, and each scan could swallow the whole following run of blanks: a
// masked template literal (a long run of spaces and newlines) cost O(run^2).
// merjax.com: layout.tsx took 5.8 s in one call, and the security and
// performance modules spent 26 s of 43 s and 38 s of 41 s there. The start now
// skips a position that only leads to blanks and a line break (the next line
// start is the same match), so results are unchanged and growth is linear.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { assertNotSuperlinear } = require('./helpers/bounded-work');
const { findFunctions } = require('../src/core/js-functions');

const IDENT = '[A-Za-z_$][\\w$]*';
// The two shapes, side by side: the regex before the fix and the one now.
const OLD_RE = `(^|[;{},\\n])([ \\t]*)((?:(?:async|static|get|set)\\s+)*\\*?\\s*)(${IDENT})\\s*\\(`;
const NEW_RE = `(^|[;{},\\n])(?![ \\t]*[\\r\\n])([ \\t]*)((?:(?:async|static|get|set)\\s+)*\\*?\\s*)(${IDENT})\\s*\\(`;

// A file whose template literal is `n` blank lines, as the masker leaves it.
const blankTemplate = (n) => `const css = \`${'\n'.repeat(n)}\`;\nclass A { run() { return css; } }\n`;
const maskedBlank = (n) => `const css =  ${' \n'.repeat(n)} ;\nclass A { run() { return css; } }\n`;

function scan(source, text) {
  const re = new RegExp(source, 'g');
  let count = 0;
  while (re.exec(text) !== null) count++;
  return count;
}

const SIZES = [1500, 12000];
const FAST = { runs: 3 };

describe('js-functions methodRe: whitespace runs', () => {
  it('CONTROL: the regex before the fix IS quadratic on blank lines (the probe can see it)', async () => {
    await assert.rejects(
      assertNotSuperlinear(assert, 'old methodRe', (n) => { const t = maskedBlank(n); return () => scan(OLD_RE, t); }, { sizes: [800, 6400], ...FAST, maxEscalation: 1 }),
      /super-linear growth/,
    );
  });

  it('the regex now in use stays linear at N and 8N blank lines', async () => {
    await assertNotSuperlinear(assert, 'new methodRe', (n) => { const t = maskedBlank(n); return () => scan(NEW_RE, t); }, { sizes: SIZES, ...FAST });
  });

  it('findFunctions itself stays linear on a template literal of N and 8N blank lines', async () => {
    await assertNotSuperlinear(assert, 'findFunctions blank template', (n) => { const t = maskedBlank(n); return () => findFunctions(t); }, { sizes: SIZES, ...FAST });
    // and the raw (unmasked) shape
    await assertNotSuperlinear(assert, 'findFunctions raw template', (n) => { const t = blankTemplate(n); return () => findFunctions(t); }, { sizes: SIZES, ...FAST });
  });

  it('the old and new regexes find the same matches on every method shape', () => {
    const text = [
      'class A {',
      '  run() { return 1; }',
      '  async load(a) { return a; }',
      '  static make() { return new A(); }',
      '  get value() { return 1; }',
      '  set value(v) {}',
      '  *gen() { yield 1; }',
      '  async *stream() { yield 1; }',
      '  static async build() {}',
      '',
      '   ',
      '  spaced',
      '  (x) { }',
      '}',
      'const o = { a() {}, async b() {}, c(x) { return x; }\n\n   \n  d() {} };',
      'f();\n\t\n\r\n  g(1) {}',
    ].join('\n');
    const all = (src) => { const re = new RegExp(src, 'g'); const out = []; let m; while ((m = re.exec(text)) !== null) out.push([m[4], m.index + m[1].length + m[2].length + m[3].length]); return out; };
    assert.deepStrictEqual(all(NEW_RE), all(OLD_RE));
    assert.ok(all(NEW_RE).length >= 12, 'the shapes are really matched');
  });

  it('CONTROL: findFunctions still finds the method shapes the scan exists for', () => {
    const text = [
      'class A {',
      '  run() { return 1; }',
      '  async load(a) { return a; }',
      '  static make() { return 2; }',
      '',
      '',
      '  after() { return 3; }',
      '}',
      'const o = { a() {}, async b() {} };',
    ].join('\n');
    const names = findFunctions(text).filter((f) => f.methodName).map((f) => f.methodName).sort();
    assert.deepStrictEqual(names, ['a', 'after', 'b', 'load', 'make', 'run']);
    // a method after a long blank run is still found (the skipped starts are not lost)
    const far = `class B {\n${' \n'.repeat(500)}  tail() {}\n}\n`;
    assert.deepStrictEqual(findFunctions(far).filter((f) => f.methodName).map((f) => f.methodName), ['tail']);
  });
});
