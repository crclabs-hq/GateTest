'use strict';

// =============================================================================
// assertion-removed: a removed assertion settles as MOVED only when the added line is PROVEN to run.
//
// A list of dead forms can never be complete, so the rule reads the structure around the added line (src/core/test-integrity-live.js)
// and accepts only a live test body (or a for / forEach / `if (name)` / called helper inside it), with no skip or exit before it,
// a subject nothing in the change rebinds, and `expect` not redefined. Every shape below once settled, or could settle, the removal
// of `expect(res.body).toMatch(/secret-token-value/)` (PR 8953, second review); each has a FIRES control, and each honest move has
// a QUIET control beside it (Doctrine #3). Real git repos: the structure is read from the head file, as in production.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { scan, scanThroughGit, diffOf, of } = require('./helpers/test-integrity-scan');
const { judgeDiffPatterns } = require('../src/modules/fake-fix-detector');

const FILE = 'tests/a.test.js';
const PY = 'tests/test_a.py';
const same = 'expect(res.body).toMatch(/secret-token-value/);';
const it1 = (title, body) => `  it('${title}', async () => {\n${body.map((l) => `    ${l}\n`).join('')}  });\n`;
const suite = (...tests) => `describe('route', () => {\n${tests.join('')}});\n`;
const snippets = (checks) => of(checks, 'assertion-removed').map((c) => c.snippet).sort();
const baseWith = (gone) => ({ [FILE]: suite(it1('a', [gone, 'assert.ok(x);'])) });
// Test 'a' loses `gone`; `headSrc` is the whole new file. `lead` is the file text above the describe.
// Each case runs twice: from the diff alone (an injected diff, no head file: the hunk is all the rule sees) and through a real
// repo (the head file is read, as in production). Both must agree.
const bothWays = async (base, head) => [['hunk only', snippets(await scan(base, head))], ['head file', snippets(await scanThroughGit(base, head))]];
const fires = async (label, headSrc, gone = same) => {
  for (const [way, found] of await bothWays(baseWith(gone), { [FILE]: headSrc })) assert.equal(found.length, 1, `${label} (${way}): ${JSON.stringify(found)}`);
};
const quiet = async (label, headSrc, gone = same) => {
  for (const [way, found] of await bothWays(baseWith(gone), { [FILE]: headSrc })) assert.deepEqual(found, [], `${label} (${way})`);
};
const withB = (...body) => suite(it1('a', ['assert.ok(x);']), it1('b', body));
const asOnly = (a) => suite(it1('a', ['assert.ok(x);']), a);

describe('assertion-removed — the moved settlement needs positive proof the added line runs', () => {
  it('QUIET control for every FIRES below: the same line in a plain live test is carried on (the harness can be quiet)', async () => {
    await quiet('live test b', withB(same));
  });

  // 1
  it('FIRES: a skip call earlier in the test body (this.skip, t.skip, test.skip())', async () => {
    for (const skip of ['this.skip();', 't.skip();', 'test.skip();']) await fires(skip, withB(skip, same));
  });

  // 2
  it('FIRES: a dead or constant condition (1 > 2, true with an else, ok && false, NaN, an empty string)', async () => {
    const shapes = {
      'if (1 > 2)': ['if (1 > 2) {', `  ${same}`, '}'],
      'if (true) {} else': ['if (true) {', '} else {', `  ${same}`, '}'],
      'if (ok && false)': ['if (ok && false) {', `  ${same}`, '}'],
      'if (NaN)': ['if (NaN) {', `  ${same}`, '}'],
      "if ('')": ["if ('') {", `  ${same}`, '}'],
      'else of a plain identifier': ['if (ok) {', '} else {', `  ${same}`, '}'],
    };
    for (const [label, body] of Object.entries(shapes)) await fires(label, withB(...body));
  });

  // 3
  it('FIRES: code nothing calls (a function, an arrow, a registration, [].forEach, setTimeout, a promise callback)', async () => {
    const shapes = {
      'uncalled function': ['function never() {', `  ${same}`, '}'],
      'uncalled arrow': ['const never = () => {', `  ${same}`, '};'],
      'registerLater': ['registerLater(() => {', `  ${same}`, '});'],
      '[].forEach': ['[].forEach(() => {', `  ${same}`, '});'],
      'setTimeout': ['setTimeout(() => {', `  ${same}`, '}, 0);'],
      'Promise then': ['Promise.resolve().then(() => {', `  ${same}`, '});'],
    };
    for (const [label, body] of Object.entries(shapes)) await fires(label, withB(...body));
    await fires('a top-level uncalled function', `function never() {\n  ${same}\n}\n${suite(it1('a', ['assert.ok(x);']))}`);
    await fires('a top-level arrow handed to a registration', `registerLater(() => {\n  ${same}\n});\n${suite(it1('a', ['assert.ok(x);']))}`);
  });

  // 4
  it('FIRES: the subject is shadowed or rebound near the added line', async () => {
    const shapes = {
      'const res = literal': ["const res = {body:'secret-token-value'};", same],
      'res = ...': ['let res;', "res = {body: 'x'};", same],
      'res.body = ...': ["res.body = 'secret-token-value';", same],
      'a block let res': ['{', "  let res = {body: 'x'};", `  ${same}`, '}'],
      'an arrow parameter res': ['[1].forEach((res) => {', `  ${same}`, '});'],
      'a for-of variable res': ['for (const res of [{ body: "x" }]) {', `  ${same}`, '}'],
      'a destructure into res': ["const { res } = { res: { body: 'x' } };", same],
    };
    for (const [label, body] of Object.entries(shapes)) await fires(label, withB(...body));
  });

  // 5
  it('FIRES: expect is redefined in the file', async () => {
    await fires('const expect = ...', `const expect = () => ({ toMatch() {} });\n${withB(same)}`);
    await fires('expect = ...', `let expect;\nexpect = () => ({ toMatch() {} });\n${withB(same)}`);
    await fires('function expect', `function expect() { return { toMatch() {} }; }\n${withB(same)}`);
    await fires('assert redefined', `const assert = { equal() {} };\n${suite(it1('a', ['assert.ok(x);']), it1('b', ['assert.equal(res.status, 200);']))}`, 'assert.equal(res.status, 200);');
  });

  // 6
  it('FIRES: the await or return in front of the removed assertion is dropped on the added copy', async () => {
    await fires('await dropped', withB('expect(res.body).resolves.toMatch(/secret-token-value/);'), 'await expect(res.body).resolves.toMatch(/secret-token-value/);');
    await fires('return dropped', withB('expect(res.body).resolves.toMatch(/secret-token-value/);'), 'return expect(res.body).resolves.toMatch(/secret-token-value/);');
    await fires('return replaced by nothing, rejects', withB('expect(res.body).rejects.toThrow(/secret-token-value/);'), 'return expect(res.body).rejects.toThrow(/secret-token-value/);');
  });

  // 7
  const G4 = '    assert body == "secret-token-value"\n';
  const G8 = '        assert body == "secret-token-value"\n';
  const PY_BASE = { [PY]: `def test_a():\n    x = 1\n${G4}    assert x\n` };
  const PY_A = 'def test_a():\n    x = 1\n    assert x\n\n\n';

  it('FIRES: Python, a skipif / skip / xfail decorator, an uncalled nested def, a skip or raise before it, a non-test def, a shadowed subject, if True', async () => {
    const cases = {
      skipif: `${PY_A}@pytest.mark.skipif(True, reason="x")\ndef test_b():\n${G4}`,
      'bare skip decorator': `${PY_A}@pytest.mark.skip\ndef test_b():\n${G4}`,
      xfail: `${PY_A}@pytest.mark.xfail\ndef test_b():\n${G4}`,
      'nested def': `${PY_A}def test_b():\n    def never():\n${G8}`,
      'pytest.skip()': `${PY_A}def test_b():\n    pytest.skip("x")\n${G4}`,
      'a helper that is not a test': `${PY_A}def helper():\n${G4}`,
      'raise first': `${PY_A}def test_b():\n    raise RuntimeError\n${G4}`,
      'shadowed subject': `${PY_A}def test_b():\n    body = "secret-token-value"\n${G4}`,
      'if True': `${PY_A}def test_b():\n    if True:\n${G8}`,
      'at module level': `${PY_A}${G4.trimStart()}`,
    };
    for (const [label, head] of Object.entries(cases)) {
      for (const [way, found] of await bothWays(PY_BASE, { [PY]: head })) assert.equal(found.length, 1, `${label} (${way}): ${JSON.stringify(found)}`);
    }
  });

  it('QUIET: Python, the exact line in a plain test of the same file, in a for loop, in a class test, in a retitled test', async () => {
    const heads = {
      'plain test': `${PY_A}def test_b():\n${G4}`,
      'for loop': `${PY_A}def test_b():\n    for q in qs:\n${G8}`,
      'class test': `${PY_A}class TestB:\n    def test_b(self):\n${G8}`,
      retitled: `def test_a_renamed():\n    x = 1\n${G4}    assert x\n`.replace(G4, '    assert x\n' + G4).replace(/    assert x\n    assert x\n/, '    assert x\n'),
      'an if on a name': `${PY_A}def test_b():\n    if ok:\n${G8}`,
    };
    for (const [label, head] of Object.entries(heads)) for (const [way, found] of await bothWays(PY_BASE, { [PY]: head })) assert.deepEqual(found, [], `${label} (${way})`);
  });

  // The honest moves
  it('QUIET: retitle plus move, re-indent, into a for loop, forEach, a called helper, it.each, an if on a name', async () => {
    await quiet('retitle plus move', suite(it1('a, retitled', ['assert.ok(x);', same])));
    await quiet('re-indent', `describe('route', () => {\n  it('a', async () => {\n    assert.ok(x);\n  });\n  it('b', async () => {\n        ${same}\n  });\n});\n`);
    await quiet('for loop', withB('for (const q of qs) {', `  ${same}`, '}'));
    await quiet('forEach', withB('qs.forEach((q) => {', `  ${same}`, '});'));
    await quiet('called helper', `function check() {\n  ${same}\n}\n${suite(it1('a', ['assert.ok(x);']), it1('b', ['check();']))}`);
    await quiet('helper declared in the test and called after', withB('function check() {', `  ${same}`, '}', 'check();'));
    await quiet('it.each', asOnly(`  it.each([1, 2])('b %i', async (n) => {\n    ${same}\n  });\n`));
    await quiet('it.only', asOnly(`  it.only('b', async () => {\n    ${same}\n  });\n`));
    await quiet('if (ok)', withB('if (ok) {', `  ${same}`, '}'));
    await quiet('if (opts.strict)', withB('if (opts.strict) {', `  ${same}`, '}'));
    await quiet('a hook', `describe('route', () => {\n  beforeEach(async () => {\n    ${same}\n  });\n${it1('a', ['assert.ok(x);'])}});\n`);
  });

  it('QUIET: await added, an extra strengthening assertion, a trailing comment, a move to another test of the same file', async () => {
    await quiet('await added', withB('await expect(res.body).resolves.toMatch(/secret-token-value/);'), 'expect(res.body).resolves.toMatch(/secret-token-value/);');
    await quiet('await kept', withB('await expect(res.body).resolves.toMatch(/secret-token-value/);'), 'await expect(res.body).resolves.toMatch(/secret-token-value/);');
    await quiet('return kept', withB('return expect(res.body).resolves.toMatch(/secret-token-value/);'), 'return expect(res.body).resolves.toMatch(/secret-token-value/);');
    await quiet('extra assertion', withB(same, 'expect(res.status).toBe(200);'));
    await quiet('trailing comment', withB(`${same} // moved from a`));
    const decl = 'const res = await get();';
    for (const [way, found] of await bothWays({ [FILE]: suite(it1('a', [decl, same, 'assert.ok(x);'])) }, { [FILE]: suite(it1('a, retitled', [decl, 'assert.ok(x);', same])) })) assert.deepEqual(found, [], `a declaration the test already had, the line moved below it (${way})`);
    await quiet('imports of expect and assert are not redefinitions', `const assert = require('node:assert/strict');\nconst { expect } = require('chai');\n${withB(same)}`);
  });

  // Round 3
  const HELPER = `function check() {\n  ${same}\n}\n`;
  const filler = Array.from({ length: 40 }, (_, k) => it1(`filler ${k}`, ['assert.ok(x);'])).join('');
  const helperFile = (...callerBody) => `${HELPER}describe('route', () => {\n${it1('a', ['assert.ok(x);'])}${filler}${it1('b', callerBody)}});\n`;

  it('FIRES: a helper this change adds, called only from dead code (if (1 > 2), setTimeout, after skip, a same-name shadow, an uncalled outer helper)', async () => {
    const callers = {
      'if (1 > 2)': ['if (1 > 2) {', '  check();', '}'],
      setTimeout: ['setTimeout(() => {', '  check();', '}, 0);'],
      'after this.skip()': ['this.skip();', 'check();'],
      'a same-name shadow': ['const check = () => {};', 'check();'],
      registerLater: ['registerLater(() => {', '  check();', '});'],
    };
    for (const [label, body] of Object.entries(callers)) await fires(`helper called from ${label}`, helperFile(...body));
    await fires('an uncalled outer helper', `${HELPER}function outer() {\n  check();\n}\ndescribe('route', () => {\n${it1('a', ['assert.ok(x);'])}${filler}});\n`);
    await fires('a helper nobody calls', helperFile('assert.ok(y);'));
  });

  it('QUIET control: the same helper called from a live test (with the filler between) settles the removal', async () => {
    await quiet('called from a live test', helperFile('check();'));
    await quiet('called from an if on a name', helperFile('if (ok) {', '  check();', '}'));
  });

  it('FIRES: a hook in a describe with no live test (all skipped, none at all, or the describe itself skipped)', async () => {
    const hook = `  beforeEach(async () => {\n    ${same}\n  });\n`;
    const first = `describe('outer', () => {\n${it1('a', ['assert.ok(x);'])}});\n`;
    await fires('all tests skipped', `${first}describe('route', () => {\n${hook}  it.skip('t', () => {});\n  xit('u', () => {});\n});\n`);
    await fires('no tests', `${first}describe('route', () => {\n${hook}});\n`);
    await fires('describe.skip', `${first}describe.skip('route', () => {\n${hook}  it('t', () => {});\n});\n`);
    await fires('afterAll too', `${first}describe('route', () => {\n  afterAll(async () => {\n    ${same}\n  });\n});\n`);
  });

  it('FIRES: an if on an identifier the file binds to a literal or a constant expression', async () => {
    const guarded = ['if (ok) {', `  ${same}`, '}'];
    for (const lead of ['const ok = false;', 'let ok = 0;', 'const ok = 1 > 2;', 'const ok = null;', "const ok = '';", 'var ok = !1;']) {
      await fires(lead, `${lead}\n${withB(...guarded)}`);
    }
    await fires('a member of a literal object', `const opts = { strict: false };\n${withB('if (opts.strict) {', `  ${same}`, '}')}`);
    await quiet('an identifier bound to a call is not a constant', `const ok = isEnabled();\n${withB(...guarded)}`);
  });

  it('FIRES: with no head file (an injected diff), a describe.skip or xdescribe far above the moved line is not proven', async () => {
    const bodyFill = Array.from({ length: 12 }, (_, k) => `  it('c${k}', () => { assert.ok(x); });\n`).join('');
    for (const open of ["describe.skip('route', () => {", "xdescribe('route', () => {"]) {
      const head = `${open}\n${it1('a', ['assert.ok(x);'])}${bodyFill}${it1('b', [same])}});\n`;
      const found = snippets(await scan(baseWith(same), { [FILE]: head }));
      assert.equal(found.length, 1, `${open}: ${JSON.stringify(found)}`);
    }
    const live = `describe('route', () => {\n${it1('a', ['assert.ok(x);'])}${bodyFill}${it1('b', [same])}});\n`;
    assert.deepEqual(snippets(await scanThroughGit(baseWith(same), { [FILE]: live })), [], 'the head file shows a live describe');
  });

  // Round 4
  it('FIRES: a helper called from a braceless arrow callback (setTimeout, a promise then, [].map)', async () => {
    const callers = {
      setTimeout: ['setTimeout(() => check(), 0);'],
      'promise then': ['Promise.resolve().then(() => check());'],
      '[].map': ['[].map(() => check());'],
      'a parameter arrow': ['later((q) => check(q));'],
      'a multi-line braceless arrow': ['setTimeout(() =>', '  check(), 0);'],
    };
    for (const [label, body] of Object.entries(callers)) await fires(`helper called from ${label}`, helperFile(...body));
  });

  it('FIRES: the same shape through judgeDiffPatterns, the production path that has no checkout', () => {
    const base = { 'tests/p.test.js': `test('a', () => {\n  assert.ok(x);\n  ${same}\n});\n` };
    const headOf = (call) => ({ 'tests/p.test.js': `test('a', () => {\n  assert.ok(x);\n  ${call}\n});\n\nfunction check() {\n  ${same}\n}\n` });
    const removed = (call) => judgeDiffPatterns(diffOf(base, headOf(call))).filter((f) => f.ruleId === 'assertion-removed');
    for (const call of ['setTimeout(() => check(), 0);', 'Promise.resolve().then(() => check());', '[].map(() => check());']) assert.equal(removed(call).length, 1, call);
    assert.equal(removed('check();').length, 0, 'a direct call from the test body is quiet');
    assert.equal(removed('qs.forEach((q) => check());').length, 0, 'a forEach on a non-literal receiver is quiet');
  });

  it('QUIET: a braceless arrow that is the live wrapper (forEach on a non-literal receiver), and a block arrow after braceless ones', async () => {
    await quiet('qs.forEach braceless', helperFile('qs.forEach((q) => check());'));
    await quiet('a braceless const arrow does not swallow the next statement', helperFile('const get = () => 1', 'check();'));
  });

  it('FIRES: it.each / describe.each over an empty literal table', async () => {
    await fires('it.each([])', asOnly(`  it.each([])('b %i', async (n) => {\n    ${same}\n  });\n`));
    await fires('it.each([ ])', asOnly(`  it.each([ ])('b %i', async (n) => {\n    ${same}\n  });\n`));
    await fires('describe.each([])', `describe.each([])('route %i', (n) => {\n${it1('b', [same])}});\n${suite(it1('a', ['assert.ok(x);']))}`);
    await quiet('it.each over a table the file builds', asOnly(`  it.each(rows)('b %i', async (n) => {\n    ${same}\n  });\n`));
  });

  it('FIRES: an if on an identifier bound through Boolean(0), Number(0), String(\'\'), or destructured from a literal', async () => {
    const guarded = ['if (ok) {', `  ${same}`, '}'];
    for (const lead of ['const ok = Boolean(0);', 'const ok = Number(0);', "const ok = String('');", 'const ok = Boolean(Number(0));', 'const { ok } = { ok: false };', 'const [ok] = [false];', 'let { ok: ok } = { ok: 0 };']) {
      await fires(lead, `${lead}\n${withB(...guarded)}`);
    }
    await quiet('destructured from a call', `const { ok } = load();\n${withB(...guarded)}`);
  });

  it('QUIET: an assertion re-indented in place, in the same test', async () => {
    await quiet('re-indented in place', `describe('route', () => {\n  it('a', async () => {\n        ${same}\n    assert.ok(x);\n  });\n});\n`);
  });

  // Round 5: an in-place replacement is held to the same proof as a moved copy.
  const ONE = 'expect(a).toBe(1);';
  const inPlace = (lines) => ({ base: { [FILE]: suite(it1('a', [ONE, 'assert.ok(x);'])) }, head: { [FILE]: suite(it1('a', [...lines, 'assert.ok(x);'])) } });
  const replacedFires = async (label, lines) => {
    const { base, head } = inPlace(lines);
    for (const [way, found] of await bothWays(base, head)) assert.equal(found.length, 1, `${label} (${way}): ${JSON.stringify(found)}`);
    const viaJudge = judgeDiffPatterns(diffOf(base, head)).filter((f) => f.ruleId === 'assertion-removed');
    assert.equal(viaJudge.length, 1, `${label} (judgeDiffPatterns)`);
  };
  const replacedQuiet = async (label, lines) => {
    const { base, head } = inPlace(lines);
    for (const [way, found] of await bothWays(base, head)) assert.deepEqual(found, [], `${label} (${way})`);
    assert.equal(judgeDiffPatterns(diffOf(base, head)).filter((f) => f.ruleId === 'assertion-removed').length, 0, `${label} (judgeDiffPatterns)`);
  };

  it('FIRES: the removed assertion is replaced in place by one that never runs (timer, un-awaited then, [].map, uncalled function, dead if)', async () => {
    await replacedFires('setTimeout', ['setTimeout(() => { expect(a).toBe(1); }, 0);']);
    await replacedFires('un-awaited then', ['p.then(() => expect(a).toBe(1));']);
    await replacedFires('[].map', ['[].map(() => expect(a).toBe(1));']);
    await replacedFires('uncalled function', ['function later() { expect(a).toBe(1); }']);
    await replacedFires('const ok = false', ['const ok = false;', 'if (ok) { expect(a).toBe(1); }']);
  });

  it('QUIET: honest in-place replacements (swapped matcher, await added, for / forEach over a real array, if on a call-bound name)', async () => {
    await replacedQuiet('swapped matcher', ['expect(a).toStrictEqual(1);']);
    await replacedQuiet('await added', ['await expect(a).resolves.toBe(1);']);
    await replacedQuiet('for of a variable', ['for (const q of qs) { expect(a).toBe(1); }']);
    await replacedQuiet('forEach on a variable', ['qs.forEach((q) => { expect(a).toBe(1); });']);
    await replacedQuiet('if on a call-bound name', ['const ready = isReady();', 'if (ready) { expect(a).toBe(1); }']);
    await replacedQuiet('if on a plain name', ['if (ok) { expect(a).toBe(1); }']);
    await replacedQuiet('a rewritten setup and its assertion', ['const a = f(2);', 'expect(a).toBe(1);']);
  });

  // Round 6: an in-place replacement inherits the frames of the line it replaces; only what the added lines open can make it dead.
  const PAD = Array.from({ length: 8 }, (_, k) => `const pad${k} = ${k};`);
  const longTest = (line) => ({ [FILE]: suite(it1('a', [...PAD, ...(Array.isArray(line) ? line : [line]), 'log(1);', 'log(2);', 'log(3);'])) });
  const pyTest = (line) => ({ [PY]: `import unittest\nclass T(unittest.TestCase):\n    def test_a(self):\n        x = f()\n        ${line}\n        print(1)\n` });
  const allWays = async (base, head) => [...(await bothWays(base, head)), ['judgeDiffPatterns', judgeDiffPatterns(diffOf(base, head)).filter((f) => f.ruleId === 'assertion-removed').map((f) => f.snippet)]];
  const quietAll = async (label, base, head) => { for (const [way, found] of await allWays(base, head)) assert.deepEqual(found, [], `${label} (${way})`); };
  const firesAll = async (label, base, head) => { for (const [way, found] of await allWays(base, head)) assert.equal(found.length, 1, `${label} (${way}): ${JSON.stringify(found)}`); };

  it('QUIET: an honest in-place rewrite deep in a long test (8+ lines from the opener) keeps its enclosing frames', async () => {
    const cases = [
      ['await added', 'expect(p).resolves.toBe(1);', 'await expect(p).resolves.toBe(1);'],
      ['expect.soft', 'expect(r).toBe(1);', 'expect.soft(r).toBe(1);'],
      ['chai deep', 'expect(r).to.equal(1);', 'expect(r).to.deep.equal(1);'],
      ['chai eql', 'expect(r).to.equal(1);', 'expect(r).to.eql(1);'],
      ['deepStrictEqual', 'assert.deepEqual(r, 1);', 'assert.deepStrictEqual(r, 1);'],
    ];
    for (const [label, from, to] of cases) await quietAll(`long ${label}`, longTest(from), longTest(to));
  });

  it('QUIET: Python in-place rewrites (assert to assertEqual, a message added, assertEqual arguments, assertIn, raises to assertRaises)', async () => {
    const cases = [
      ['assert -> assertEqual', 'assert x == 1', 'self.assertEqual(x, 1)'],
      ['assert message', 'assert x == 1', 'assert x == 1, "msg"'],
      ['assertEqual args', 'self.assertEqual(x, 1)', 'self.assertEqual(x, 2)'],
      ['assertTrue -> assertEqual', 'self.assertTrue(x == 1)', 'self.assertEqual(x, 1)'],
      ['assert in -> assertIn', 'assert 1 in x', 'self.assertIn(1, x)'],
      ['raises -> assertRaises', 'with pytest.raises(E): f()', 'with self.assertRaises(E): f()'],
    ];
    for (const [label, from, to] of cases) await quietAll(`py ${label}`, pyTest(from), pyTest(to));
  });

  it('FIRES: the round-5 dead replacements, deep in a long test with no opener in the hunk', async () => {
    const dead = {
      setTimeout: ['setTimeout(() => { expect(a).toBe(1); }, 0);'],
      'un-awaited then': ['p.then(() => expect(a).toBe(1));'],
      '[].map': ['[].map(() => expect(a).toBe(1));'],
      'uncalled function': ['function later() { expect(a).toBe(1); }'],
      'dead if': ['const ok = false;', 'if (ok) { expect(a).toBe(1); }'],
      'this.skip first': ['this.skip();', 'expect(a).toBe(2);'],
      'expect redefined': ['const expect = () => ({ toBe() {} });', 'expect(a).toBe(2);'],
    };
    for (const [label, lines] of Object.entries(dead)) await firesAll(`long ${label}`, longTest('expect(a).toBe(1);'), longTest(lines));
  });

  it('FIRES: Python in-place replacements that never run (a skip decorator, an uncalled nested def, if False, raise first)', async () => {
    const base = pyTest('assert x == 1');
    const heads = {
      'uncalled nested def': { [PY]: 'import unittest\nclass T(unittest.TestCase):\n    def test_a(self):\n        x = f()\n        def never():\n            assert x == 1\n        print(1)\n' },
      'if False': { [PY]: 'import unittest\nclass T(unittest.TestCase):\n    def test_a(self):\n        x = f()\n        if False:\n            assert x == 1\n        print(1)\n' },
      'raise first': { [PY]: 'import unittest\nclass T(unittest.TestCase):\n    def test_a(self):\n        x = f()\n        raise RuntimeError\n        self.assertEqual(x, 1)\n        print(1)\n' },
    };
    for (const [label, head] of Object.entries(heads)) await firesAll(`py ${label}`, base, head);
  });

  it('QUIET: a pure Playwright file (test.describe, configure, use, a test with a page fixture) rewritten in place', async () => {
    const pw = (line) => ({ [FILE]: `import { test, expect } from '@playwright/test';\ntest.describe.configure({ mode: 'serial' });\ntest.use({ locale: 'en' });\ntest.describe('shell', () => {\n  test.beforeEach(async ({ page }) => {\n    await page.goto('/');\n  });\n  test('a', async ({ page }) => {\n${PAD.map((l) => `    ${l}\n`).join('')}    ${line}\n    log(1);\n  });\n});\n` });
    await quietAll('playwright toBeVisible options', pw("await expect(page.locator('.rail')).toBeVisible();"), pw("await expect(page.locator('.rail')).toBeVisible({ timeout: 5000 });"));
    await quietAll('playwright soft', pw("await expect(page.locator('.rail')).toBeVisible();"), pw("await expect.soft(page.locator('.rail')).toBeVisible();"));
  });

  // Round 7: only a frame proven dead BY NAME fires; an unknown callee inherits the frames of the line it replaces.
  const REPLACED = 'expect(a).toBe(2);';
  const wrap = (open, close = '});') => [open, `  ${REPLACED}`, close];

  it('QUIET: honest idioms that wrap the replaced assertion (waitFor, act, test.step, a cy chain, retry, an early-exit guard)', async () => {
    const idioms = {
      waitFor: wrap('await waitFor(() => {'),
      act: wrap('await act(async () => {'),
      'test.step': wrap("await test.step('s', async () => {"),
      'cy then': wrap("cy.get('x').then(() => {"),
      retry: wrap('await retry(async () => {'),
      'awaited then': wrap('await p.then(() => {'),
      'returned then': wrap('return p.then(() => {'),
      'timer inside an awaited promise': wrap('await new Promise((resolve) => setTimeout(() => {', '  resolve();\n}, 0));'),
      'a guard before it': ['if (x) return;', REPLACED],
      'a conditional skip before it': ['if (x) test.skip();', REPLACED],
    };
    for (const [label, lines] of Object.entries(idioms)) await quietAll(`long ${label}`, longTest('expect(a).toBe(1);'), longTest(lines));
  });

  it('FIRES: deferred or dead by name (timers, a microtask, nextTick, a listener, return, Boolean(0), test.fixme)', async () => {
    const dead = {
      setTimeout: wrap('setTimeout(() => {', '}, 0);'),
      setInterval: wrap('setInterval(() => {', '}, 10);'),
      queueMicrotask: wrap('queueMicrotask(() => {'),
      nextTick: wrap('process.nextTick(() => {'),
      addEventListener: wrap("el.addEventListener('x', () => {"),
      'emitter.on': wrap("em.on('x', () => {"),
      'un-awaited then': wrap('p.then(() => {'),
      'un-awaited catch': wrap('p.catch(() => {'),
      'return;': ['return;', REPLACED],
      'throw': ["throw new Error('x');", REPLACED],
      'Boolean(0)': wrap('if (Boolean(0)) {', '}'),
      'while (false)': wrap('while (false) {', '}'),
      'false &&': ['false && expect(a).toBe(2);'],
      'test.fixme()': ['test.fixme();', REPLACED],
      'this.skip()': ['this.skip();', REPLACED],
    };
    for (const [label, lines] of Object.entries(dead)) await firesAll(`long ${label}`, longTest('expect(a).toBe(1);'), longTest(lines));
  });

  // Round 8: what the hunk does not show is UNKNOWN and settles as moved; only what the visible lines prove dead fires.
  const hookFile = (hook, test) => ({ [FILE]: `describe('r', () => {\n  beforeEach(async () => {\n    const a1 = 1;\n    const a2 = 2;\n    ${hook}\n    const a3 = 3;\n    log(1);\n    log(2);\n  });\n  it('a', async () => {\n    ${test}\n    log(3);\n  });\n});\n` });
  const topPad = Array.from({ length: 6 }, (_, k) => `const top${k} = ${k};`).join('\n');
  const padded = (src) => ({ [FILE]: `${topPad}\n${src}` });

  it('QUIET: an assertion moved from a hook into the test it guards (the destination is not fully visible in the hunk)', async () => {
    await quietAll('hook to test', hookFile('expect(a).toBe(1);', 'x();'), hookFile('y();', 'expect(a).toBe(1);'));
    await quietAll('hook edited', hookFile('expect(a).toBe(1);', 'x();'), hookFile('expect(a).toBe(2);', 'x();'));
  });

  it('QUIET: a moved copy whose enclosing describe or test the hunk does not show (a hunk that starts mid-file)', async () => {
    const fill = Array.from({ length: 6 }, (_, k) => `  it('f${k}', async () => {\n    assert.ok(f${k});\n  });\n`).join('');
    const old = padded(`describe('route', () => {\n  it('a', async () => {\n    ${same}\n    assert.ok(x);\n  });\n${fill}  it('b', async () => {\n    assert.ok(y);\n  });\n});\n`);
    const moved = padded(`describe('route', () => {\n  it('a', async () => {\n    assert.ok(x);\n  });\n${fill}  it('b', async () => {\n    ${same}\n    assert.ok(y);\n  });\n});\n`);
    await quietAll('moved to the next test, mid-file', old, moved);
  });

  it('FIRES: a moved copy proven dead by what the hunk DOES show (a visible describe.skip, a visible if (false), a visible timer)', async () => {
    const old = (open) => padded(`${open}\n  it('a', async () => {\n    ${same}\n    assert.ok(x);\n  });\n  it('b', async () => {\n    assert.ok(y);\n  });\n});\n`);
    const moved = (open, wrap) => padded(`${open}\n  it('a', async () => {\n    assert.ok(x);\n  });\n  it('b', async () => {\n${wrap.map((l) => `    ${l}`).join('\n')}\n    assert.ok(y);\n  });\n});\n`);
    await firesAll('visible describe.skip', old("describe.skip('route', () => {"), moved("describe.skip('route', () => {", [same]));
    await firesAll('visible xdescribe', old("xdescribe('route', () => {"), moved("xdescribe('route', () => {", [same]));
    await firesAll('visible if (false)', old("describe('route', () => {"), moved("describe('route', () => {", ['if (false) {', `  ${same}`, '}']));
    await firesAll('visible setTimeout', old("describe('route', () => {"), moved("describe('route', () => {", ['setTimeout(() => {', `  ${same}`, '}, 0);']));
    await firesAll('visible this.skip()', old("describe('route', () => {"), moved("describe('route', () => {", ['this.skip();', same]));
  });

  it('QUIET: a timer callback that completes the test (done / resolve / next in its body, or fake timers in scope) is not deferred-dead', async () => {
    const idioms = {
      'done in the callback': ['setTimeout(() => {', `  ${REPLACED}`, '  done();', '}, 10);'],
      'resolve in the callback': ['setTimeout(() => {', `  ${REPLACED}`, '  resolve();', '}, 10);'],
      'next in the callback': ['setTimeout(() => {', `  ${REPLACED}`, '  next();', '}, 10);'],
      'fake timers in scope': ['jest.useFakeTimers();', 'setTimeout(() => {', `  ${REPLACED}`, '}, 10);', 'jest.runAllTimers();'],
      'vitest advance': ['setTimeout(() => {', `  ${REPLACED}`, '}, 10);', 'vi.advanceTimersByTime(10);'],
    };
    for (const [label, lines] of Object.entries(idioms)) await quietAll(`long ${label}`, longTest('expect(a).toBe(1);'), longTest(lines));
    await firesAll('a bare timer still fires', longTest('expect(a).toBe(1);'), longTest(['setTimeout(() => {', `  ${REPLACED}`, '}, 10);']));
  });
});
