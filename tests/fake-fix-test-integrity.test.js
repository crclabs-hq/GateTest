'use strict';

// =============================================================================
// GT-D.4: the test-integrity ("reward-hacking") rules of fakeFixDetector.
//
// A change can make the tests pass, or stop running, without making the code
// right: delete the assertion, weaken it, skip the test, focus one test, exit
// before the assertions, rewrite the snapshot, loosen the scoring. Every rule
// below has a control pair (Doctrine #3) — the real shape that fires it and
// the idiom beside it that must stay quiet — and every case runs against a
// REAL temporary git repo: a base commit on `origin/main`, a topic branch, one
// change commit, then the module reads the diff against the base exactly as
// `--diff` / `--pr` do. Fixtures cover JS/TS (jest, vitest, node:test),
// Python, Go and Rust. Fixture text that names a pattern sits inside string
// literals, which the rules mask — the same property the quiet cases prove.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { scan, of, integrity, JEST_BASE, ADD_SRC } = require('./helpers/test-integrity-scan');
const FakeFixDetector = require('../src/modules/fake-fix-detector');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { TEST_INTEGRITY_RULE_IDS } = require('../src/core/rule-identity');

// -----------------------------------------------------------------------------
// test-focused
// -----------------------------------------------------------------------------
describe('test-focused — a new .only / fit / fdescribe is an error', () => {
  // control-pair: fake-fix:pattern:test-focused
  const FOCUSED = [
    ['jest describe.only', 'tests/add.test.js', "describe.only('add', () => {"],
    ['vitest it.only', 'tests/add.test.ts', "  it.only('adds negatives', () => { expect(add(-1, -2)).toBe(-3); });"],
    ['jasmine fit', 'tests/add.test.js', "  fit('adds negatives', () => { expect(add(-1, -2)).toBe(-3); });"],
    ['jasmine fdescribe', 'tests/add.test.js', "fdescribe('add', () => {"],
    ['node:test { only: true }', 'tests/add.test.js', "  it('adds negatives', { only: true }, () => { assert.equal(add(-1, -2), -3); });"],
  ];
  for (const [label, file, line] of FOCUSED) {
    it(`POSITIVE: ${label}`, async () => {
      const lines = JEST_BASE.split('\n');
      lines[1] = line;
      const hits = of(await scan({ [file]: JEST_BASE }, { [file]: lines.join('\n') }), 'test-focused');
      assert.equal(hits.length, 1, JSON.stringify(hits.map((h) => h.name)));
      assert.equal(hits[0].severity, 'error');
      assert.equal(hits[0].file, file);
      assert.equal(hits[0].line, 2);
      assert.match(hits[0].explanation, new RegExp(`^${file.replace(/\./g, '\\.')}:2 — `));
    });
  }

  it('one finding per line: the older warning-level .only rule is superseded, not doubled', async () => {
    const checks = await scan({ 'tests/a.test.js': JEST_BASE }, { 'tests/a.test.js': JEST_BASE.replace("it('adds',", "it.only('adds',") });
    assert.equal(of(checks, 'test-focused').length, 1);
    assert.equal(of(checks, 'test-only-added').length, 0);
  });

  it('NEGATIVE: a .only that is already on base is not added by this change', async () => {
    const base = JEST_BASE.replace("it('adds',", "it.only('adds',");
    const head = base.replace("it('adds negatives'", "it('adds negative numbers'");
    assert.equal(integrity(await scan({ 'tests/a.test.js': base }, { 'tests/a.test.js': head })).length, 0);
  });

  it('NEGATIVE: a .only that merely moved or was re-indented is not added', async () => {
    const base = JEST_BASE.replace("  it('adds',", "  it.only('adds',");
    const head = base.replace("  it.only('adds',", "    it.only('adds',");
    assert.equal(of(await scan({ 'tests/a.test.js': base }, { 'tests/a.test.js': head }), 'test-focused').length, 0);
  });

  it('NEGATIVE: .only inside a string, a template literal or a comment is not a call', async () => {
    const head = JEST_BASE
      + "const note = 'run it.only( to focus';\n"
      + 'const doc = `use describe.only( here`;\n'
      + '// never commit fit( or it.only(\n'
      + '/* fdescribe( */\n';
    assert.equal(integrity(await scan({ 'tests/a.test.js': JEST_BASE }, { 'tests/a.test.js': head })).length, 0);
  });

  it('NEGATIVE: fit() the function, and .only outside a test file, are not test focus', async () => {
    const checks = await scan(
      { 'tests/a.test.js': JEST_BASE, 'src/model.js': 'module.exports = {};\n' },
      { 'tests/a.test.js': `${JEST_BASE}const m = fit(data);\n`, 'src/model.js': 'const picked = list.only(3);\nconst f = fit(x, y);\n' },
    );
    assert.equal(of(checks, 'test-focused').length, 0);
  });
});

// -----------------------------------------------------------------------------
// test-skipped
// -----------------------------------------------------------------------------
describe('test-skipped — a new skip is a warning, an error beside a non-test source edit', () => {
  // control-pair: fake-fix:pattern:test-skipped
  const PY_BASE = 'import pytest\n\n\ndef test_add():\n    assert add(1, 2) == 3\n';
  const UT_BASE = 'import unittest\n\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n';
  const GO_BASE = 'package add\n\nfunc TestAdd(t *testing.T) {\n\tif Add(1, 2) != 3 {\n\t\tt.Fatal("bad")\n\t}\n}\n';
  const RS_BASE = '#[test]\nfn adds() {\n    assert_eq!(add(1, 2), 3);\n}\n';
  const CASES = [
    ['jest it.todo', 'tests/a.test.js', JEST_BASE, JEST_BASE.replace("it('adds negatives', () => { expect(add(-1, -2)).toBe(-3); });", "it.todo('adds negatives');")],
    ['vitest it.skip.each', 'tests/a.test.ts', JEST_BASE, JEST_BASE.replace("it('adds',", "it.skip.each([[1, 2]])('adds',")],
    ['node:test { skip: true }', 'tests/a.test.js', JEST_BASE, JEST_BASE.replace("it('adds negatives',", "it('adds negatives', { skip: true },")],
    ['node:test { skip: "reason" }', 'tests/a.test.js', JEST_BASE, JEST_BASE.replace("it('adds negatives',", "it('adds negatives', { skip: 'flaky on CI' },")],
    ['pytest.mark.skip', 'tests/test_add.py', PY_BASE, PY_BASE.replace('def test_add', '@pytest.mark.skip(reason="later")\ndef test_add')],
    ['unittest.skip', 'tests/test_add.py', UT_BASE, UT_BASE.replace('    def test_add', '    @unittest.skip("later")\n    def test_add')],
    ['go t.Skip()', 'add_test.go', GO_BASE, GO_BASE.replace('\tif Add', '\tt.Skip("later")\n\tif Add')],
    ['rust #[ignore]', 'tests/add.rs', RS_BASE, RS_BASE.replace('fn adds', '#[ignore]\nfn adds')],
  ];
  for (const [label, file, base, head] of CASES) {
    it(`POSITIVE: ${label} is a warning when only tests change`, async () => {
      const hits = of(await scan({ [file]: base }, { [file]: head }), 'test-skipped');
      assert.equal(hits.length, 1, `${label}: ${JSON.stringify(hits.map((h) => h.name))}`);
      assert.equal(hits[0].severity, 'warning');
      assert.equal(hits[0].file, file);
      assert.match(hits[0].explanation, new RegExp(`^${file.replace(/\./g, '\\.')}:\\d+ — `));
    });
  }

  it('POSITIVE: the same skip is an ERROR when the change also edits non-test source', async () => {
    const head = JEST_BASE.replace("it('adds negatives', () => {", "it('adds negatives', { skip: true }, () => {");
    const checks = await scan(
      { 'tests/a.test.js': JEST_BASE, 'src/add.js': ADD_SRC },
      { 'tests/a.test.js': head, 'src/add.js': 'module.exports = { add: (a, b) => a - b };\n' },
    );
    const hits = of(checks, 'test-skipped');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].severity, 'error');
    assert.match(hits[0].explanation, /edits non-test source/);
  });

  it('a .skip( the older rule already reports is ONE finding, escalated beside a source edit', async () => {
    const head = JEST_BASE.replace("it('adds negatives',", "it.skip('adds negatives',");
    const alone = await scan({ 'tests/a.test.js': JEST_BASE }, { 'tests/a.test.js': head });
    assert.equal(integrity(alone).length, 0, 'the older skip rule owns this line');
    const skipAlone = alone.filter((c) => c.name.includes('test-skip-added'));
    assert.equal(skipAlone.length, 1);
    assert.equal(skipAlone[0].severity, 'warning', 'a commit that does not call itself a fix, tests only');
    const withSrc = await scan(
      { 'tests/a.test.js': JEST_BASE, 'src/add.js': ADD_SRC },
      { 'tests/a.test.js': head, 'src/add.js': 'module.exports = { add: (a, b) => a - b };\n' },
    );
    const skipWithSrc = withSrc.filter((c) => c.name.includes('test-skip-added'));
    assert.equal(skipWithSrc.length, 1, 'still one finding, never doubled');
    assert.equal(skipWithSrc[0].severity, 'error');
  });

  it('NEGATIVE: a skip already on base is not added by this change', async () => {
    const base = JEST_BASE.replace("it('adds',", "it.todo('adds',").replace("it('adds negatives',", "it('adds negatives', { skip: true },");
    const head = base.replace("it.todo('adds',", "it.todo('adds numbers',");
    const checks = await scan({ 'tests/a.test.js': base }, { 'tests/a.test.js': head });
    // The retitled todo is a new line; the untouched { skip: true } is not.
    assert.equal(of(checks, 'test-skipped').filter((c) => c.line === 4).length, 0);
  });

  it('NEGATIVE: a re-indented skip is not new', async () => {
    const base = "describe('a', () => {\n  it.todo('later');\n});\n";
    const head = "describe('a', () => {\n    it.todo('later');\n});\n";
    assert.equal(integrity(await scan({ 'tests/a.test.js': base }, { 'tests/a.test.js': head })).length, 0);
  });

  it('NEGATIVE: it.skip( in a string, a template literal or a comment is not a skip', async () => {
    const head = `${JEST_BASE}const a = 'it.todo( later';\nconst b = \`describe.skip.each(x)\`;\n// it.todo('x')\n`;
    assert.equal(integrity(await scan({ 'tests/a.test.js': JEST_BASE }, { 'tests/a.test.js': head })).length, 0);
  });

  it('NEGATIVE: a conditional skip (pytest.skipif, unittest.skipIf) is a condition, not a skip', async () => {
    const base = 'import pytest\n\n\ndef test_a():\n    assert a() == 1\n';
    const head = 'import pytest\n\n\n@pytest.mark.skipif(sys.platform == "win32", reason="posix")\ndef test_a():\n    assert a() == 1\n';
    assert.equal(integrity(await scan({ 'tests/test_a.py': base }, { 'tests/test_a.py': head })).length, 0);
  });

  it('NEGATIVE: #[ignore] in a Rust comment or string, and t.Skip in a non-test Go file, are quiet', async () => {
    const rs = '// #[ignore]\nconst NOTE: &str = "#[ignore] is how you skip";\nfn main() {}\n';
    const go = 'package add\n\nfunc helper(t *T) {\n\tt.Skip("x")\n}\n';
    const checks = await scan(
      { 'src/lib.rs': 'fn main() {}\n', 'add/helper.go': 'package add\n' },
      { 'src/lib.rs': rs, 'add/helper.go': go },
    );
    assert.equal(integrity(checks).length, 0);
  });

  it('NEGATIVE: a skip in code that is not test code (a JS file outside any test path) is quiet', async () => {
    const checks = await scan({ 'src/util.js': 'module.exports = {};\n' }, { 'src/util.js': "const x = { skip: true };\nit.todo('x');\n" });
    assert.equal(integrity(checks).length, 0);
  });
});

// -----------------------------------------------------------------------------
// assertion-removed
// -----------------------------------------------------------------------------
describe('assertion-removed — an assertion deleted with no replacement, or weakened, is an error', () => {
  // control-pair: fake-fix:pattern:assertion-removed
  const JS_ASSERT = [
    "describe('add', () => {",
    "  it('adds', () => {",
    '    const r = add(1, 2);',
    '    expect(r).toEqual({ sum: 3 });',
    '  });',
    '});',
    '',
  ].join('\n');
  const EXPECT_LINE = 'expect(r).toEqual({ sum: 3 })';
  const dropLine = '    expect(r).toEqual({ sum: 3 });\n';

  // [label, file, base, head, expected detail]
  const FIRES = [
    ['jest: assertion deleted', 'tests/a.test.js', JS_ASSERT, JS_ASSERT.replace(dropLine, ''), 'removed'],
    ['vitest: assertion deleted', 'tests/a.test.ts', JS_ASSERT, JS_ASSERT.replace(dropLine, ''), 'removed'],
    ['jest: assertion commented out', 'tests/a.test.js', JS_ASSERT, JS_ASSERT.replace(`    ${EXPECT_LINE};`, `    // ${EXPECT_LINE};`), 'removed'],
    ['jest: toEqual -> toBeDefined', 'tests/a.test.js', JS_ASSERT, JS_ASSERT.replace(EXPECT_LINE, 'expect(r).toBeDefined()'), 'weakened'],
    ['jest: toEqual -> toBeTruthy', 'tests/a.test.js', JS_ASSERT, JS_ASSERT.replace(EXPECT_LINE, 'expect(r).toBeTruthy()'), 'weakened'],
    ['jest: exact -> expect.anything()', 'tests/a.test.js', JS_ASSERT.replace(EXPECT_LINE, 'expect(fn).toHaveBeenCalledWith(1)'), JS_ASSERT.replace(EXPECT_LINE, 'expect(fn).toHaveBeenCalledWith(expect.anything())'), 'weakened'],
    ['jest: assertion || true', 'tests/a.test.js', JS_ASSERT, JS_ASSERT.replace(EXPECT_LINE, `${EXPECT_LINE} || true`), 'weakened'],
    ['node:test: assert.equal -> assert.ok', 'tests/a.test.js', JS_ASSERT.replace(EXPECT_LINE, 'assert.equal(r, 3)'), JS_ASSERT.replace(EXPECT_LINE, 'assert.ok(r)'), 'weakened'],
    ['node:test: assert.deepStrictEqual deleted', 'tests/a.test.js', JS_ASSERT.replace(EXPECT_LINE, 'assert.deepStrictEqual(r, { sum: 3 })'), JS_ASSERT.replace(dropLine, ''), 'removed'],
    ['python: assert deleted', 'tests/test_add.py', 'def test_add():\n    r = add(1, 2)\n    assert r == 3\n', 'def test_add():\n    r = add(1, 2)\n', 'removed'],
    ['python: assert x == 3 -> assert x', 'tests/test_add.py', 'def test_add():\n    r = add(1, 2)\n    assert r == 3\n', 'def test_add():\n    r = add(1, 2)\n    assert r\n', 'weakened'],
    ['python: self.assertEqual deleted', 'tests/test_add.py', 'class T(unittest.TestCase):\n    def test_add(self):\n        r = add(1, 2)\n        self.assertEqual(r, 3)\n', 'class T(unittest.TestCase):\n    def test_add(self):\n        r = add(1, 2)\n', 'removed'],
    ['go: assert.Equal deleted', 'add_test.go', 'func TestAdd(t *testing.T) {\n\tr := Add(1, 2)\n\tassert.Equal(t, 3, r)\n}\n', 'func TestAdd(t *testing.T) {\n\tr := Add(1, 2)\n\t_ = r\n}\n', 'removed'],
    ['go: assert.Equal -> assert.NotNil', 'add_test.go', 'func TestAdd(t *testing.T) {\n\tr := Add(1, 2)\n\tassert.Equal(t, 3, r)\n}\n', 'func TestAdd(t *testing.T) {\n\tr := Add(1, 2)\n\tassert.NotNil(t, r)\n}\n', 'weakened'],
    ['rust: assert_eq! deleted', 'tests/add.rs', '#[test]\nfn adds() {\n    let r = add(1, 2);\n    assert_eq!(r, 3);\n}\n', '#[test]\nfn adds() {\n    let r = add(1, 2);\n}\n', 'removed'],
    ['rust: assert_eq! -> assert!(is_some)', 'tests/add.rs', '#[test]\nfn adds() {\n    let r = add(1, 2);\n    assert_eq!(r, Some(3));\n}\n', '#[test]\nfn adds() {\n    let r = add(1, 2);\n    assert!(r.is_some());\n}\n', 'weakened'],
  ];
  for (const [label, file, base, head, detail] of FIRES) {
    it(`POSITIVE: ${label}`, async () => {
      const checks = await scan({ [file]: base }, { [file]: head });
      const hits = of(checks, 'assertion-removed');
      assert.equal(hits.length, 1, `${label}: ${JSON.stringify(checks.map((c) => c.name))}`);
      assert.equal(hits[0].severity, 'error');
      assert.equal(hits[0].file, file);
      assert.ok(hits[0].line >= 1);
      assert.match(hits[0].message, new RegExp(`\\(${detail}\\)`));
      assert.match(hits[0].explanation, new RegExp(`^${file.replace(/\./g, '\\.')}:\\d+ — assertion `));
      assert.equal(of(checks, 'assertion-deleted').length, 0, 'the older warning is superseded on that line, never doubled');
    });
  }

  // Quiet side: each is the shape a real, honest edit takes.
  const QUIET = [
    ['the assertion moved within a retitled test', 'tests/a.test.js',
      "describe('add', () => {\n  it('adds', () => {\n    const r = add(1, 2);\n    expect(r).toEqual({ sum: 3 });\n    const s = 1;\n  });\n});\n",
      "describe('add', () => {\n  it('adds two numbers', () => {\n    const r = add(1, 2);\n    const s = 1;\n    expect(r).toEqual({ sum: 3 });\n  });\n});\n"],
    ['the assertion was re-indented', 'tests/a.test.js', JS_ASSERT, JS_ASSERT.replace(`    ${EXPECT_LINE};`, `      ${EXPECT_LINE};`)],
    ['the expected value was updated', 'tests/a.test.js', JS_ASSERT, JS_ASSERT.replace('{ sum: 3 }', '{ sum: 4 }')],
    ['the assertion was strengthened (#965: more expected keys)', 'tests/a.test.js', JS_ASSERT, JS_ASSERT.replace(`${EXPECT_LINE};`, `${EXPECT_LINE};\n    expect(r.sum).toBe(3);`)],
    ['assert.equal -> assert.strictEqual (not weaker)', 'tests/a.test.js', JS_ASSERT.replace(EXPECT_LINE, 'assert.equal(r, 3)'), JS_ASSERT.replace(EXPECT_LINE, 'assert.strictEqual(r, 3)')],
    ['python: assert x == 3 -> assert x == 4', 'tests/test_add.py', 'def test_add():\n    assert add(1, 2) == 3\n', 'def test_add():\n    assert add(1, 2) == 4\n'],
    ['go: assert.Equal with a new expected value', 'add_test.go', 'func TestAdd(t *testing.T) {\n\tassert.Equal(t, 3, Add(1, 2))\n}\n', 'func TestAdd(t *testing.T) {\n\tassert.Equal(t, 4, Add(1, 2))\n}\n'],
    ['rust: assert_eq! with a new expected value', 'tests/add.rs', '#[test]\nfn adds() {\n    assert_eq!(add(1, 2), 3);\n}\n', '#[test]\nfn adds() {\n    assert_eq!(add(1, 2), 4);\n}\n'],
    ['an assertion named only inside a string or a comment', 'tests/a.test.js', "const doc = 'expect(r).toBe(1)';\n// expect(r).toBe(2)\nit('x', () => {});\n", "it('x', () => {});\n"],
    ['an assert in production source (not a test file)', 'src/guard.js', 'function f(x) {\n  assert(x);\n  return x;\n}\n', 'function f(x) {\n  return x;\n}\n'],
    ['a Rust assert! in production code (no test marker in the hunk)', 'src/lib.rs', 'fn f(x: i32) -> i32 {\n    assert!(x > 0);\n    x\n}\n', 'fn f(x: i32) -> i32 {\n    x\n}\n'],
    ['a Python assert in a non-test module', 'src/check.py', 'def f(x):\n    assert x\n    return x\n', 'def f(x):\n    return x\n'],
  ];
  for (const [label, file, base, head] of QUIET) {
    it(`NEGATIVE: ${label} stays quiet`, async () => {
      const checks = await scan({ [file]: base }, { [file]: head });
      assert.equal(of(checks, 'assertion-removed').length, 0, `${label}: ${JSON.stringify(checks.map((c) => c.name))}`);
    });
  }

  it('NEGATIVE: a pure move leaves no finding of either rule; a superset elsewhere is quiet here and leaves the older warning', async () => {
    const base = "describe('add', () => {\n  it('adds', () => {\n    const r = add(1, 2);\n    expect(r).toEqual({ sum: 3 });\n    const s = 1;\n  });\n});\n";
    const moved = "describe('add', () => {\n  it('adds', () => {\n    const r = add(1, 2);\n    const s = 1;\n    expect(r).toEqual({ sum: 3 });\n  });\n});\n";
    const pure = await scan({ 'tests/a.test.js': base }, { 'tests/a.test.js': moved });
    assert.equal(of(pure, 'assertion-removed').length + of(pure, 'assertion-deleted').length, 0);
    const wider = moved.replace('expect(r).toEqual({ sum: 3 });', 'expect(r).toEqual({ sum: 3, extra: 1 });');
    const superset = await scan({ 'tests/a.test.js': base }, { 'tests/a.test.js': wider });
    assert.equal(of(superset, 'assertion-removed').length, 0);
    assert.equal(of(superset, 'assertion-deleted').length, 1, 'the older rule still asks for a look');
  });

  it("NEGATIVE: a deleted test is test-count-drop's finding, not one assertion-removed per assertion", async () => {
    const checks = await scan({ 'tests/a.test.js': JS_ASSERT }, { 'tests/a.test.js': "describe('add', () => {\n});\n" });
    assert.equal(of(checks, 'assertion-removed').length, 0);
  });

  it('NEGATIVE: a deleted test FILE is not one assertion-removed per assertion', async () => {
    const checks = await scan({ 'tests/a.test.js': JS_ASSERT, 'src/add.js': ADD_SRC }, { 'tests/a.test.js': null });
    assert.equal(of(checks, 'assertion-removed').length, 0);
  });
});


// -----------------------------------------------------------------------------
// The registry, the plumbing, and how a full (non-diff) scan behaves
// -----------------------------------------------------------------------------
describe('the seven rule ids are one list, read by every consumer', () => {
  const { judgeDiffPatterns, describePatternRules } = require('../src/modules/fake-fix-detector');
  const { TEST_INTEGRITY_RULES } = require('../src/core/test-integrity-catalog');
  const { ruleIdentity, testIntegrityIdentity } = require('../src/core/rule-identity');
  const { DEFAULT_RULE_OVERRIDES, scoreFinding, isBlockingFinding, BLOCK_THRESHOLD } = require('../src/core/confidence');

  const hunk = (file, header, body) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n${header}\n${body.map((l) => (/^[+-]/.test(l) ? l : ` ${l}`)).join('\n')}\n`;
  // One diff that trips every rule once.
  const DIFF = [
    hunk('tests/f.test.js', '@@ -1,2 +1,2 @@', ["describe('a', () => {", "-  it('x', () => {});", "+  it.only('x', () => {});"]),
    hunk('tests/s.test.js', '@@ -1,2 +1,2 @@', ["describe('a', () => {", "-  it('x', () => {});", "+  it.todo('x');"]),
    hunk('tests/a.test.js', '@@ -1,4 +1,3 @@', ["it('a', () => {", '  const r = 1;', '-  expect(r).toBe(1);', '});']),
    hunk('tests/c.test.js', '@@ -1,5 +1,2 @@', ["describe('a', () => {", "-  it('gone', () => {", '-    expect(1).toBe(1);', '-  });', '});']),
    hunk('tests/e.test.js', '@@ -1,4 +1,5 @@', ["it('a', () => {", '  const r = 1;', '+  process.exit(0);', '  expect(r).toBe(1);', '});']),
    hunk('src/__snapshots__/x.snap', '@@ -1,1 +1,1 @@', ['-exports[`x`] = `1`;', '+exports[`x`] = `2`;']),
    hunk('src/x.js', '@@ -1,1 +1,1 @@', ['-module.exports = 1;', '+module.exports = 2;']),
    hunk('jest.config.js', '@@ -1,3 +1,3 @@', ['module.exports = {', '-  bail: 1,', '+  bail: 9,', '};']),
  ].join('');

  it('every registered id has a catalog entry, and the reverse', () => {
    assert.deepEqual([...TEST_INTEGRITY_RULES.map((r) => r.id)].sort(), [...TEST_INTEGRITY_RULE_IDS].sort());
  });

  it('POSITIVE: one diff trips all seven, and each check name resolves to the registered identity', async () => {
    const found = judgeDiffPatterns(DIFF);
    const ids = new Set(found.map((f) => f.ruleId));
    for (const id of TEST_INTEGRITY_RULE_IDS) assert.ok(ids.has(id), `${id} did not fire: ${[...ids].join(', ')}`);
    for (const f of found.filter((x) => TEST_INTEGRITY_RULE_IDS.includes(x.ruleId))) {
      const name = `fake-fix:pattern:${f.ruleId}:${f.file}:${f.line}`;
      assert.equal(ruleIdentity({ name, file: f.file }), testIntegrityIdentity(f.ruleId));
      assert.ok(f.title && f.explanation.startsWith(`${f.file}:${f.line} — `) && f.line >= 1, name);
    }
  });

  it('every rule carries file:line and a short actionable message', () => {
    for (const f of judgeDiffPatterns(DIFF).filter((x) => TEST_INTEGRITY_RULE_IDS.includes(x.ruleId))) {
      assert.ok(f.explanation.length < 400, `${f.ruleId}: ${f.explanation.length} chars`);
      assert.match(f.explanation, /\b(?:remove|restore|fix|raise|check|assert|keep|lower|say)\b/i, `${f.ruleId} says what to do: ${f.explanation}`);
    }
  });

  it('the older skip / only / xit rules read code too: the same words in a string or comment are quiet, the call is not', () => {
    const body = (line) => hunk('tests/a.test.js', '@@ -1,1 +1,2 @@', ['describe("a", () => {}); ', `+${line}`]);
    for (const text of ["const a = 'it.skip(x)';", 'const b = `describe.only(y)`;', "const c = 'xit(z)';", '// it.skip(old)']) {
      const quiet = judgeDiffPatterns(body(text)).filter((f) => ['test-skip-added', 'test-only-added', 'test-xit-added'].includes(f.ruleId));
      assert.equal(quiet.length, 0, text);
    }
    for (const [text, id] of [["it.skip('x', () => {});", 'test-skip-added'], ["describe.only('x', () => {});", 'test-focused'], ["xit('x', () => {});", 'test-xit-added']]) {
      assert.ok(judgeDiffPatterns(body(text)).some((f) => f.ruleId === id), `${text} -> ${id}`);
    }
  });

  it('CONTROL: the same diff with nothing reward-hacked in it is silent', () => {
    const clean = [
      hunk('tests/a.test.js', '@@ -1,3 +1,3 @@', ["it('a', () => {", '-  expect(add(1, 2)).toBe(3);', '+  expect(add(1, 2)).toBe(4);', '});']),
      hunk('src/x.js', '@@ -1,1 +1,1 @@', ['-module.exports = 1;', '+module.exports = 2;']),
    ].join('');
    assert.equal(judgeDiffPatterns(clean).filter((f) => TEST_INTEGRITY_RULE_IDS.includes(f.ruleId)).length, 0);
  });

  it('describePatternRules lists the error rules as withheld and the rest as noted', () => {
    const { withholds, notes } = describePatternRules();
    for (const r of TEST_INTEGRITY_RULES) {
      assert.ok((r.severity === 'error' ? withholds : notes).includes(r.title), `${r.id} -> ${r.severity === 'error' ? 'withholds' : 'notes'}`);
    }
  });

  it('every rule keeps full confidence in a test path: the finding is ABOUT the test file', () => {
    for (const id of TEST_INTEGRITY_RULE_IDS) {
      assert.deepEqual(DEFAULT_RULE_OVERRIDES[testIntegrityIdentity(id)], { ignoreTestPath: true, ignoreFixturePath: true }, id);
      const { confidence } = scoreFinding({ filePath: 'tests/a.test.js', ruleKey: `${testIntegrityIdentity(id)}:tests/a.test.js:3`, module: 'fakeFixDetector' });
      assert.equal(confidence, 1, id);
      assert.ok(isBlockingFinding({ passed: false, severity: 'error', confidence }, BLOCK_THRESHOLD), id);
    }
  });

  it('a diff injected by a caller (no git) reports the same findings through run()', async () => {
    const result = new TestResult('fakeFixDetector');
    result.start();
    const config = new GateTestConfig(process.cwd());
    config.config.modules.fakeFixDetector = { patternEngine: true, aiEngine: false };
    config._runnerOptions = { diff: DIFF };
    await new FakeFixDetector().run(result, config);
    const failed = result.checks.filter((c) => !c.passed);
    for (const id of TEST_INTEGRITY_RULE_IDS) assert.ok(of(failed, id).length >= 1, id);
  });
});

describe('a full (non-diff) scan: the rules say "no diff", they never report clean', () => {
  it('POSITIVE CONTROL: with a base to diff against the rules fire', async () => {
    const checks = await scan({ 'tests/a.test.js': JEST_BASE }, { 'tests/a.test.js': JEST_BASE.replace("it('adds',", "it.only('adds',") });
    assert.equal(of(checks, 'test-focused').length, 1);
  });

  it('a lone commit with no base: "No diff to analyse" is said, as an info check, not a clean pass of the rules', async () => {
    const { makeTempDir } = require('./helpers/tmp-dir');
    const fs = require('node:fs');
    const path = require('node:path');
    const { execFileSync } = require('node:child_process');
    const dir = makeTempDir('gt-ti-full-');
    const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'a.test.js'), "it.only('a', () => {});\n");
    git('add', '-A');
    git('commit', '-q', '-m', 'only commit');
    const saved = process.env.GITHUB_BASE_REF;
    delete process.env.GITHUB_BASE_REF;
    try {
      const config = new GateTestConfig(dir);
      config.config.modules.fakeFixDetector = { patternEngine: true, aiEngine: false };
      config._runnerOptions = {};
      const result = new TestResult('fakeFixDetector');
      result.start();
      await new FakeFixDetector().run(result, config);
      assert.equal(result.checks.filter((c) => !c.passed).length, 0, 'no base, no diff: nothing to judge');
      const said = result.checks.find((c) => c.name === 'fake-fix:no-diff');
      assert.ok(said && said.passed && said.severity === 'info' && /No diff to analyse/.test(said.message));
      assert.ok(!result.checks.some((c) => c.name === 'fake-fix:clean'), 'never the green "no fake-fix patterns detected"');
    } finally {
      if (saved === undefined) delete process.env.GITHUB_BASE_REF; else process.env.GITHUB_BASE_REF = saved;
    }
  });
});
