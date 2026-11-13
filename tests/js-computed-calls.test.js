'use strict';
// =============================================================================
// GT-F.18 — code built from a string, reached through a COMPUTED name
// =============================================================================
// Review of #6980 round 5 (notes c33/c34) made any code-from-string form in a
// file void the proof that a flag parameter is "off unless the caller turns it
// on" (tests/code-quality-console-deliberate.test.js). It matched the names as
// words on the masked text, so a name written as a string slipped past:
//
//     globalThis["ev" + "al"]("charge(c, true)")
//
// src/core/js-computed-calls.js folds the key from the raw text. Every case
// below is a file whose only visible caller passes `false` and which ALSO
// reaches code-from-string through a computed name: the debug-guarded
// console.log on line 2 must be an ERROR (the proof is void). Beside each
// family is its control: a lookup table, a constant that is not one of the
// names, a write, a local called `self`, a timer handed a function — a
// WARNING (the proof stands), so the rule is not "any bracket call blocks".
//
// The fixtures spell the two names through a join so this file holds no
// call-shaped token for the static scan to read.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { assertNotSuperlinear } = require('./helpers/bounded-work');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CodeQualityModule = require('../src/modules/code-quality');
const { GateTestConfig } = require('../src/core/config');
const { computedHiddenCall, computedHiddenReason, foldValue, COMPUTED_ACCESS_WHY } = require('../src/core/js-computed-calls');

const EV = ['ev', 'al'].join('');
const FN = ['Func', 'tion'].join('');
const PKG = JSON.stringify({ name: 'lib', version: '1.0.0', main: 'src/index.js' });
const PRIV = "function charge(card, debug) {\n  if (debug) console.log('charging', card.number);\n  return card;\n}\n";

/** { line: severity } for the console findings of src/a.js in a published package. */
async function consoleSeverities(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-computed-calls-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), PKG);
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.js'), source);
    const checks = [];
    const result = { addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); }, addInfo() {} };
    await new CodeQualityModule().run(result, new GateTestConfig(root));
    const out = {};
    for (const c of checks) {
      if (c.passed || !/console\.log/.test(c.id) || c.meta.file !== 'src/a.js') continue;
      out[c.meta.line] = c.meta.severity || 'error';
    }
    return out;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** A module whose only visible caller passes `false`, plus `body` inside the exported function. */
const withBody = (body) => `${PRIV}export const pay = (c, k) => { charge(c, false); ${body} };\n`;

describe('GT-F.18 — a computed name that spells eval or the Function constructor voids the proof (c33/c34 family)', () => {
  const cases = {
    'a literal key': `return globalThis["${EV}"]("charge(c, true)");`,
    'a concatenated key (the c33 shape)': `return globalThis['ev' + 'al']("charge(c, true)");`,
    'window[name] with name a constant string': `const name = "${EV}"; return window[name]("charge(c, true)");`,
    'a constant built by concatenation': `const name = 'ev' + 'al'; return window[name]("charge(c, true)");`,
    'an array joined': `return self[['ev', 'al'].join('')]("charge(c, true)");`,
    'a reversed string': `return global['lave'.split('').reverse().join('')]("charge(c, true)");`,
    'String.fromCharCode': `return globalThis[String.fromCharCode(101, 118, 97, 108)]("charge(c, true)");`,
    'a hex escape': `return globalThis['ev\\x61l']("charge(c, true)");`,
    'atob of a constant': `return globalThis[atob('ZXZhbA==')]("charge(c, true)");`,
    'a template with a constant hole': 'return globalThis[`ev${"al"}`]("charge(c, true)");',
    'case folded': `return globalThis['${EV.toUpperCase()}'.toLowerCase()]("charge(c, true)");`,
    'optional chaining': `return globalThis?.["${EV}"]("charge(c, true)");`,
    'an alias of the global object': `const g = globalThis; return g['ev' + 'al']("charge(c, true)");`,
    'the Function constructor by a computed name': `return globalThis['${FN}']("c", "return charge(c, true)")(c);`,
    'the Function constructor built from parts': `return window['Func' + 'tion']("c", "return charge(c, true)")(c);`,
    'a timer handed a string': `globalThis['set' + 'Timeout']("charge(c, true)", 0);`,
    'constructor reached by a computed key and handed a string': `return (() => {})['constructor']("return charge(c, true)")();`,
    'a computed key in a destructuring pattern': `const { ['ev' + 'al']: run } = globalThis; return run("charge(c, true)");`,
    'Reflect.get on a computed name': `return Reflect.get(globalThis, 'ev' + 'al')("charge(c, true)");`,
    'a key the file cannot fold, read from the global object (not proven)': `return window[k]("charge(c, true)");`,
  };
  for (const [name, body] of Object.entries(cases)) {
    it(`${name} — an error`, async () => {
      assert.deepStrictEqual(await consoleSeverities(withBody(body)), { 2: 'error' }, body);
    });
  }

  it('c33 as it was written: the direct form stays an error', async () => {
    assert.deepStrictEqual(await consoleSeverities(withBody(`return ${EV}("charge(c, true)");`)), { 2: 'error' });
  });
});

describe('GT-F.18 control pairs — the same shapes with nothing eval-like in the key stay a warning (the proof stands)', () => {
  const quiet = {
    'a handler table indexed by a parameter (obj[key]())': 'const handlers = { a() {}, b() {} }; return handlers[k](c);',
    'window[name] with name a constant that is not eval-like': 'const name = "innerWidth"; return window[name];',
    'window[name] with name built from parts that are not eval-like': 'const name = "inner" + "Width"; return window[name];',
    'a computed key on a local called self (var self = this)': 'var self = this; return self[k](c);',
    'a timer handed a function through a computed name': "globalThis['set' + 'Timeout'](() => charge(c, false), 0);",
    'a write to the global object through a computed key': 'globalThis[k] = c; return c;',
    'array indexing and a numeric key': 'const xs = [1, 2, 3]; return xs[0] + xs[c.i];',
    'an array literal that names the words (no call)': `const names = ['${EV}', '${FN}']; return names.includes(k);`,
    'an object literal with a computed key of that name (data, not a pattern)': `return { ['ev' + 'al']: 1 };`,
    'a template whose hole cannot fold, on a non-global receiver': 'return handlers[`on${k}`];',
  };
  for (const [name, body] of Object.entries(quiet)) {
    it(`${name} — a warning`, async () => {
      assert.deepStrictEqual(await consoleSeverities(withBody(body)), { 2: 'warning' }, body);
    });
  }

  it('the words only in a string or a comment — still a warning (c32 control)', async () => {
    const src = `${PRIV}// globalThis['ev' + 'al'] is never used here\nconst note = "window[k] and globalThis['${EV}']";\nexport const pay = (c) => charge(c, false);\nexport { note };\n`;
    assert.deepStrictEqual(await consoleSeverities(src), { 2: 'warning' });
  });
});

describe('foldValue — the constant a key spells, or null', () => {
  const state = (src) => ({ code: src, raw: src });
  const fold = (src, st = state(src)) => foldValue(src, st, 0, new Set());

  it('folds literals, concatenation, escapes, arrays and calls it models', () => {
    assert.strictEqual(fold("'ev' + 'al'"), EV);
    assert.strictEqual(fold("['f', 'oo'].join('')"), 'foo');
    assert.strictEqual(fold("['a', 'b'].join()"), 'a,b');
    assert.strictEqual(fold("'cba'.split('').reverse().join('')"), 'abc');
    assert.strictEqual(fold("'a\\u0062c'"), 'abc');
    assert.strictEqual(fold('String.fromCharCode(104, 105)'), 'hi');
    assert.strictEqual(fold("'ABC'.toLowerCase()"), 'abc');
    assert.strictEqual(fold("'abcdef'.slice(1, 3)"), 'bc');
  });

  it('a constant bound once folds; one that is reassigned, or a parameter, does not', () => {
    const once = "const k = 'ev' + 'al';\nuse(k);";
    assert.strictEqual(fold('k', state(once)), EV);
    const twice = "let k = 'ev' + 'al';\nk = other;\n";
    assert.strictEqual(fold('k', state(twice)), null);
    assert.strictEqual(fold('param', state('const x = 1;')), null);
  });

  it('anything it does not model is null, never a guess', () => {
    for (const src of ['decode(blob)', "'a' + b", 'k ? "x" : "y"', "['a', b].join('')", '`a${b}`', "'abc'.unknownMethod()"]) {
      assert.strictEqual(fold(src), null, src);
    }
  });

  it('a self-referencing constant terminates', () => {
    const src = 'const a = b;\nconst b = a;\n';
    assert.strictEqual(fold('a', state(src)), null);
  });
});

describe('computedHiddenCall — judged on the per-file state', () => {
  const st = (src) => ({ code: src.replace(/(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g, (m, q, body) => q + ' '.repeat(body.length) + q), raw: src });

  it('fires on the computed forms and not on a plain lookup', () => {
    assert.strictEqual(computedHiddenCall(st(`globalThis['${EV}'](x)`)), true);
    assert.strictEqual(computedHiddenCall(st("table[kind](x)")), false);
    assert.strictEqual(computedHiddenCall(st("const a = [1, 2]; a[0]")), false);
  });

  it('says WHY: an unfolded key off the global object names the access and the reason, with its line', () => {
    const r = computedHiddenReason(st('const a = 1;\nreturn window[fnName](x);\n'));
    assert.strictEqual(r.kind, 'computed-global-access');
    assert.strictEqual(r.line, 2);
    assert.match(r.why, /window\[fnName\]/);
    assert.ok(r.why.includes(COMPUTED_ACCESS_WHY));
    assert.strictEqual(COMPUTED_ACCESS_WHY, 'computed global access — cannot prove it isn\'t eval');
    assert.strictEqual(computedHiddenReason(st('globalThis[name](x)')).kind, 'computed-global-access');
  });

  it('says WHY: a key that folds to the eval name is code-from-string, a different reason', () => {
    const r = computedHiddenReason(st(`globalThis['${EV}'](x)`));
    assert.strictEqual(r.kind, 'code-from-string');
    assert.match(r.why, /code built from a string/);
  });

  it('CONTROL: a lookup table, a constant that is not a runner, a write, a local named self — no reason', () => {
    assert.strictEqual(computedHiddenReason(st('handlers[type](x)')), null);
    assert.strictEqual(computedHiddenReason(st('const name = "innerWidth"; window[name]')), null);
    assert.strictEqual(computedHiddenReason(st('globalThis[key] = v;')), null);
    assert.strictEqual(computedHiddenReason(st('const self = {};\nself[key](x);')), null);
  });

  it('js-flag-callers records the reason on the file state when the proof is voided by a computed global access', () => {
    const state = { code: 'window[fnName](x);', raw: 'window[fnName](x);', repo: null, blocks: [], exported: false };
    // The proof function reads state.hiddenCall first: run the state through the same path the flag proof takes.
    const { callersLeaveOff } = require('../src/core/js-flag-callers');
    const info = { exported: false, nameAt: 0, fnName: 'f' };
    assert.strictEqual(callersLeaveOff(state, info, 0, [], 0, new Set()), false);
    assert.strictEqual(state.hiddenWhy && state.hiddenWhy.kind, 'computed-global-access');
    assert.ok(state.hiddenWhy.why.includes(COMPUTED_ACCESS_WHY));
  });

  it('stays linear on a file of many distinct keys (the lookup budget bounds the work)', async () => {
    const bodyOf = (n) => Array.from({ length: n }, (_, i) => `v${i}[k${i}]`).join(';\n');
    assert.strictEqual(computedHiddenCall(st(bodyOf(3000))), false);
    // Growth, not a wall clock: 8x the keys must cost about 8x, not 64x. maxEscalation 4: above ~24 000 keys this
    // lookup shows allocator / GC noise of its own (measured x19-27 for 8x at 12 000 -> 96 000, unloaded).
    await assertNotSuperlinear(assert, 'computedHiddenCall', (n) => { const s = st(bodyOf(n)); return () => computedHiddenCall(s); }, { sizes: [375, 3000], maxEscalation: 4 });
  });
});
