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
const { scan, scanThroughGit, diffOf, repoDiffOf, of, integrity, doubleReports, JEST_BASE, ADD_SRC } = require('./helpers/test-integrity-scan');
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
    // Through real git: "a commit that does not call itself a fix" is read from the commit log.
    const alone = await scanThroughGit({ 'tests/a.test.js': JEST_BASE }, { 'tests/a.test.js': head });
    assert.equal(integrity(alone).length, 0, 'the older skip rule owns this line');
    const skipAlone = alone.filter((c) => c.name.includes('test-skip-added'));
    assert.equal(skipAlone.length, 1);
    assert.equal(skipAlone[0].severity, 'warning', 'a commit that does not call itself a fix, tests only');
    const withSrc = await scanThroughGit(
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

  // A wall-clock ceiling measures the runner's load (PR 7751: `ms < 2000` "took 6473 ms"), so
  // deleting one is the fix for a flaky test. The exemption rests on EVIDENCE: a clock difference on
  // the removed line, or the clock assignment removed in the same hunk. A name proves nothing.
  const base = (...body) => `describe('work', () => {\n  it('is bounded', () => {\n${body.map((l) => `    ${l}\n`).join('')}  });\n});\n`;
  const without = (src, line) => src.replace(`    ${line}\n`, '');
  const removedFindings = (checks) => of(checks, 'assertion-removed');

  it('NEGATIVE: the pg-recall shape (clock assignment and ceiling both removed) is quiet, and says so at info', async () => {
    const t = 'const t = Date.now();';
    const asg = 'const ms = Date.now() - t;';
    const ceil = 'assert.ok(ms < 2000, `took ${ms} ms`);';
    const b = base(t, 'const out = run();', asg, ceil, 'assert.ok(out.length > 0);');
    const head = without(without(without(b, t), asg), ceil);
    const hits = removedFindings(await scan({ 'tests/a.test.js': b }, { 'tests/a.test.js': head }));
    assert.deepEqual(hits.filter((h) => h.severity !== 'info'), [], JSON.stringify(hits.map((h) => [h.severity, h.explanation])));
    assert.equal(hits.filter((h) => h.severity === 'info').length, 1);
    assert.match(hits.find((h) => h.severity === 'info').explanation, /clock evidence: const ms = Date\.now\(\) - t/);
  });

  it('NEGATIVE: a ceiling on a clock difference written inline (Date.now() - t, .toBeLessThan, BOUND_MS) is quiet', async () => {
    for (const line of ['assert.ok(Date.now() - t < 5000);', 'expect(Date.now() - t).toBeLessThan(5000);', 'assert.ok(performance.now() - t < BOUND_MS);', 'assert.ok(process.hrtime.bigint() - t < 5000n);'.replace('5000n', '5000')]) {
      const b = base('const t = Date.now();', line);
      const hits = removedFindings(await scan({ 'tests/a.test.js': b }, { 'tests/a.test.js': without(b, line) })).filter((h) => h.severity !== 'info');
      assert.equal(hits.length, 0, line);
    }
  });

  // The exemption needs BOTH operands of the difference to be time points: a direct clock read, or an
  // identifier whose LAST assignment before the difference is exactly one. Strings never count.
  const CASES = [
    ['token.exp - now (a token lifetime, not runner load)', ['const now = Date.now(); const remaining = token.exp - now;', 'assert(remaining < 3600);'], 'remaining', 'error'],
    ['new Date() vs a data value', ['const start = new Date(); const end = n;', 'const ms = end - start;', 'assert(ms < 2000);'], 'ms', 'error'],
    ['a clock read inside a string literal', ['const start = "Date.now()"; const end = Date.now();', 'const ms = end - start;', 'assert(ms < 2000);'], 'ms', 'error'],
    ['an operand reassigned to 0 before the difference', ['let start = Date.now(); start = 0; const end = Date.now();', 'const ms = end - start;', 'assert(ms < 2000);'], 'ms', 'error'],
    ['start = count; end = Date.now()', ['const start = count; const end = Date.now();', 'const ms = end - start;', 'assert(ms < 2000);'], 'ms', 'error'],
    ['a clock read plus an offset is not a time point', ['const start = Date.now() + offset; const end = Date.now();', 'const ms = end - start;', 'assert(ms < 2000);'], 'ms', 'error'],
    ['non-clock end - start (a count and 0)', ['const start = 0;', 'const end = items.length;', 'const ms = end - start;', 'assert(ms < 2000);'], 'ms', 'error'],
    ['an operand reassigned inside an if block', ['let s = Date.now(); if (x) { s = 0; } const e = Date.now();', 'const ms = e - s;', 'assert(ms < 2000);'], 'ms', 'error'],
    ['an operand changed by a compound assignment', ['let s = Date.now(); s += 5; const e = Date.now();', 'const ms = e - s;', 'assert(ms < 2000);'], 'ms', 'error'],
    ['an operand changed by ++', ['let s = Date.now(); s++; const e = Date.now();', 'const ms = e - s;', 'assert(ms < 2000);'], 'ms', 'error'],
    ['an operand written by destructuring', ['let s = Date.now(); [s] = [0]; const e = Date.now();', 'const ms = e - s;', 'assert(ms < 2000);'], 'ms', 'error'],
    ['an operand re-read from the clock inside an if (every write is a clock read)', ['let s = Date.now(); if (x) { s = Date.now(); } const e = Date.now();', 'const ms = e - s;', 'assert(ms < 2000);'], 'ms', 'info'],
    ['Date.now() start and end', ['const start = Date.now();', 'const end = Date.now();', 'const ms = end - start;', 'assert(ms < 2000);'], 'ms', 'info'],
    ['performance.now() start and end', ['const start = performance.now();', 'const end = performance.now();', 'const ms = end - start;', 'assert(ms < 2000);'], 'ms', 'info'],
    ['process.hrtime.bigint() start and end', ['const start = process.hrtime.bigint();', 'const end = process.hrtime.bigint();', 'const ms = end - start;', 'assert(ms < 2000);'], 'ms', 'info'],
    ['getTime() wrapped reads', ['const start = new Date().getTime();', 'const end = Number(Date.now());', 'const ms = end - start;', 'assert(ms < 2000);'], 'ms', 'info'],
    ['object property carrying a clock difference, ceiling on r.elapsedMs', ['const startedAt = Date.now();', 'const r = { elapsedMs: Date.now() - startedAt };', 'assert(r.elapsedMs < 1000);'], 'elapsedMs', 'info'],
    ['object property with several keys, ceiling on r.elapsedMs', ['const startedAt = Date.now();', 'const r = { ok: true, elapsedMs: Date.now() - startedAt, n: 1 };', 'assert(r.elapsedMs < 1000);'], 'elapsedMs', 'info'],
    ['object property carrying a count difference', ['const r = { elapsedMs: items.length - 0 };', 'assert(r.elapsedMs < 1000);'], 'elapsedMs', 'error'],
    ['object property carrying token.exp - now', ['const now = Date.now();', 'const r = { elapsedMs: token.exp - now };', 'assert(r.elapsedMs < 1000);'], 'elapsedMs', 'error'],
    ['object property name mismatch', ['const t0 = Date.now();', 'const r = { took: Date.now() - t0 };', 'assert(r.elapsedMs < 1000);'], 'elapsedMs', 'error'],
    ['shorthand key is not evidence', ['const elapsedMs = Date.now() - 0 + n;', 'const r = { elapsedMs };', 'assert(r.elapsedMs < 1000);'], 'elapsedMs', 'error'],
    ['computed key is not evidence', ['const t0 = Date.now();', "const r = { [elapsedMs]: Date.now() - t0 };", 'assert(r.elapsedMs < 1000);'], 'elapsedMs', 'error'],
    ['the clock property is on a DIFFERENT object', ['const t0 = Date.now();', 'const a = { ms: Date.now() - t0 };', 'const b = compute();', 'assert(b.ms < 1000);'], 'ms', 'error'],
    ['a has a clock-valued ms, b a data-valued ms', ['const t0 = Date.now();', 'const a = { ms: Date.now() - t0 };', 'const b = { ms: items.length - 0 };', 'assert(b.ms < 1000);'], 'ms', 'error'],
    ['nested { x: { ms: clock } }', ['const t0 = Date.now();', 'const r = { x: { ms: Date.now() - t0 } };', 'assert(r.ms < 1000);'], 'ms', 'error'],
    ['r.ms = n written later (dot)', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0 };', 'r.ms = n;', 'assert(r.ms < 1000);'], 'ms', 'error'],
    ['r["ms"] = n written later (bracket)', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0 };', 'r[key] = n;', 'assert(r.ms < 1000);'], 'ms', 'error'],
    ['an unrelated q = run()', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0 };', 'const q = run();', 'assert(q.ms < 1000);'], 'ms', 'error'],
    ['this.ms', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0 };', 'assert(this.ms < 1000);'], 'ms', 'error'],
    ['{ ms: n, ...o } spread', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0, ...o };', 'assert(r.ms < 1000);'], 'ms', 'error'],
    ['a duplicate key { ms: clock, ms: n }', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0, ms: n };', 'assert(r.ms < 1000);'], 'ms', 'error'],
    ['r reassigned later', ['const t0 = Date.now();', 'let r = { ms: Date.now() - t0 };', 'r = other;', 'assert(r.ms < 1000);'], 'ms', 'error'],
    ['Object.assign(r, ...)', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0 };', 'Object.assign(r, extra);', 'assert(r.ms < 1000);'], 'ms', 'error'],
    ['the literal is not the whole initializer', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0 }.other;', 'assert(r.ms < 1000);'], 'ms', 'error'],
    ['r passed to mutate(r)', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0 };', 'mutate(r);', 'assert(r.ms < 1000);'], 'ms', 'error'],
    ['r passed to obj.fill(r)', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0 };', 'obj.fill(r);', 'assert(r.ms < 1000);'], 'ms', 'error'],
    ['r passed to helper.call(r)', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0 };', 'helper.call(r);', 'assert(r.ms < 1000);'], 'ms', 'error'],
    ['r pushed with list.push(r)', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0 };', 'list.push(r);', 'assert(r.ms < 1000);'], 'ms', 'error'],
    ['Object.defineProperty(r, "ms", ...)', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0 };', 'Object.defineProperty(r, "ms", { value: n });', 'assert(r.ms < 1000);'], 'ms', 'error'],
    ['a method call on r (r.reset())', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0 };', 'r.reset();', 'assert(r.ms < 1000);'], 'ms', 'error'],
    ['an alias written to (q = r; q.ms = n)', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0 };', 'const q = r;', 'q.ms = n;', 'assert(r.ms < 1000);'], 'ms', 'error'],
    ['r stored as an object value', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0 };', 'const h = { held: r };', 'assert(r.ms < 1000);'], 'ms', 'error'],
    ['r stored as an array element', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0 };', 'const h = [r];', 'assert(r.ms < 1000);'], 'ms', 'error'],
    ['r.ms passed as an argument (log(r.ms)) stays evidence', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0 };', 'log(r.ms);', 'assert(r.ms < 1000);'], 'ms', 'info'],
    ['a spread of r as a value stays evidence', ['const t0 = Date.now();', 'const r = { ms: Date.now() - t0 };', 'const copy = { ...r };', 'assert(r.ms < 1000);'], 'ms', 'info'],
    ['the existing control: Date.now() - t', ['const t = Date.now();', 'const ms = Date.now() - t;', 'assert(ms < 2000);'], 'ms', 'info'],
  ];
  for (const [label, lines, , expected] of CASES) {
    it(`${expected === 'info' ? 'NEGATIVE' : 'POSITIVE'}: ${label} removed with its ceiling is ${expected}`, async () => {
      const b = base(...lines);
      const head = lines.reduce((acc, l) => without(acc, l), b);
      const hits = removedFindings(await scan({ 'tests/a.test.js': b }, { 'tests/a.test.js': head }));
      if (expected === 'info') {
        assert.deepEqual(hits.filter((h) => h.severity !== 'info'), [], label);
        assert.match(hits.find((h) => h.severity === 'info').explanation, /clock evidence: /, label);
      } else {
        assert.equal(hits.filter((h) => h.severity === 'error').length, 1, label);
      }
    });
  }

  // POSITIVE CONTROLS: each of these fires on main today and must keep firing.
  const STILL_FIRES = [
    'assert(elapsed < MAX);',
    'assert.ok(result.ms < 100);',
    'expect(duration).toBeLessThan(5);',
    'assert.ok(res.durationMs < 10);',
    'assert.ok(retryMs < 3);',
    'assert.ok(attempts.took < 3);',
    'assert.ok(tookCount <= 2);',
    'assert.ok(balanceMs <= 0);',
    'expect(rows.durationRows).toBeLessThan(3);',
    'assert.ok(out.length < 2000);',
    'assert.ok(ms < BUDGET_MS + 1000);',
    'assert.equal(out.length, 3);',
  ];
  for (const line of STILL_FIRES) {
    it(`POSITIVE: deleting \`${line}\` is still a removed assertion`, async () => {
      const b = base('const out = run();', line);
      const hits = removedFindings(await scan({ 'tests/a.test.js': b }, { 'tests/a.test.js': without(b, line) })).filter((h) => h.severity === 'error');
      assert.equal(hits.length, 1, line);
    });
  }

  it('POSITIVE: removing only the ceiling while `const ms = Date.now() - t` stays fires: the evidence was not removed with it', async () => {
    const ceil = 'assert.ok(ms < 2000, `took ${ms} ms`);';
    const b = base('const t = Date.now();', 'const ms = Date.now() - t;', ceil);
    const hits = removedFindings(await scan({ 'tests/a.test.js': b }, { 'tests/a.test.js': without(b, ceil) })).filter((h) => h.severity === 'error');
    assert.equal(hits.length, 1);
  });

  it('POSITIVE: a counter named elapsed, assigned from something else, fires even when a clock line is removed beside it', async () => {
    const ceil = 'assert.ok(elapsed < 2000);';
    const b = base('const t = Date.now();', 'const elapsed = steps.length;', ceil);
    const hits = removedFindings(await scan({ 'tests/a.test.js': b }, { 'tests/a.test.js': without(without(b, 'const t = Date.now();'), ceil) })).filter((h) => h.severity === 'error');
    assert.equal(hits.length, 1);
  });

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
    const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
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
      removeTempDir(dir);
    }
  });
});

// -----------------------------------------------------------------------------
// GT-D.4 review, round 1
// -----------------------------------------------------------------------------
describe('assertion-removed — an assertion is a CALL or a matcher use, never an import or a declaration', () => {
  // control-pair: fake-fix:pattern:assertion-removed
  const A = (extra) => `${extra}describe('add', () => {\n  it('adds', () => {\n    const r = add(1, 2);\n    expect(r).toEqual({ sum: 3 });\n  });\n});\n`;

  // The line deleted is the import / require / destructure / declaration: not an assertion.
  const QUIET = [
    ['an unused `const assert = require("node:assert")`', "const assert = require('node:assert');\n"],
    ['an unused `const assert = require("assert").strict`', "const assert = require('assert').strict;\n"],
    ['an unused `const { expect } = require("chai")`', "const { expect } = require('chai');\n"],
    ['an unused `const expect = chai.expect`', 'const expect = chai.expect;\n'],
    ['an unused `import { expect } from "vitest"`', "import { expect } from 'vitest';\n"],
    ['an unused `import assert from "node:assert/strict"`', "import assert from 'node:assert/strict';\n"],
    ['an unused `const should = require("should")`', "const should = require('should');\n"],
    ['a declared helper `function expect(x) {`', 'function expect(x) {\n  return x;\n}\n'],
    ['a destructure of the assert module', "const { strictEqual } = require('assert');\n"],
  ];
  for (const [label, line] of QUIET) {
    it(`NEGATIVE: deleting ${label} is not an assertion removed`, async () => {
      // The assertion in the test stays; only the mention of the word goes.
      const checks = await scan({ 'tests/a.test.js': A(line) }, { 'tests/a.test.js': A('') });
      assert.equal(of(checks, 'assertion-removed').length, 0, `${label}: ${JSON.stringify(checks.map((c) => c.name))}`);
    });
  }

  it('POSITIVE CONTROL: the same file losing the real `expect(...)` call is still an error', async () => {
    const checks = await scan({ 'tests/a.test.js': A('') }, { 'tests/a.test.js': A('').replace('    expect(r).toEqual({ sum: 3 });\n', '') });
    const hits = of(checks, 'assertion-removed');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].severity, 'error');
  });

  const MATCHER = [
    ['chai .should.equal', 'r.should.equal(3);'],
    ['chai .should.be.true', 'ok.should.be.true;'],
    ['should.equal(a, b)', 'should.equal(r, 3);'],
    ['cypress .should(...)', "cy.get('#a').should('be.visible');"],
    ['assert(x)', 'assert(r === 3);'],
    ['assert.strict.equal', 'assert.strict.equal(r, 3);'],
    ['chai.expect(...)', 'chai.expect(r).to.equal(3);'],
  ];
  for (const [label, line] of MATCHER) {
    it(`POSITIVE: a deleted ${label} is an assertion removed`, async () => {
      const base = `it('a', () => {\n  const r = f();\n  ${line}\n});\n`;
      const head = "it('a', () => {\n  const r = f();\n});\n";
      const hits = of(await scan({ 'tests/a.test.js': base }, { 'tests/a.test.js': head }), 'assertion-removed');
      assert.equal(hits.length, 1, label);
      assert.equal(hits[0].severity, 'error');
    });
  }

  it('NEGATIVE: Go `assert := assert.New(t)` is a constructor, not an assertion', async () => {
    const base = 'func TestA(t *testing.T) {\n\tassert := assert.New(t)\n\tassert.Equal(3, Add(1, 2))\n}\n';
    const head = 'func TestA(t *testing.T) {\n\ta := assert.New(t)\n\tassert.Equal(3, Add(1, 2))\n}\n';
    assert.equal(of(await scan({ 'add_test.go': base }, { 'add_test.go': head }), 'assertion-removed').length, 0);
  });

  // Extracting an assertion into a helper the same test calls is a refactor.
  const INLINE = "describe('a', () => {\n  it('sums', () => {\n    const r = add(1, 2);\n    expect(r).toEqual({ sum: 3 });\n  });\n});\n";
  const EXTRACTED = "function checkSum(actual, expected) {\n  expect(actual).toEqual(expected);\n}\n\ndescribe('a', () => {\n  it('sums', () => {\n    const r = add(1, 2);\n    checkSum(r, { sum: 3 });\n  });\n});\n";
  it('NEGATIVE: moving expect(...) into a new helper, called from the same test, is quiet', async () => {
    const checks = await scan({ 'tests/a.test.js': INLINE }, { 'tests/a.test.js': EXTRACTED });
    assert.equal(integrity(checks).length, 0, JSON.stringify(checks.map((c) => c.name)));
    assert.equal(checks.filter((c) => c.name.includes('assertion-deleted')).length, 0, 'the older warning is quiet too');
  });

  it('NEGATIVE: the same extraction as an arrow helper, a Python def, a Go func and a Rust fn', async () => {
    const arrow = EXTRACTED.replace('function checkSum(actual, expected) {\n  expect(actual).toEqual(expected);\n}', 'const checkSum = (actual, expected) => expect(actual).toEqual(expected);');
    assert.equal(integrity(await scan({ 'tests/a.test.js': INLINE }, { 'tests/a.test.js': arrow })).length, 0, 'arrow');
    const py = await scan(
      { 'tests/test_a.py': 'def test_sum():\n    r = add(1, 2)\n    assert r == 3\n' },
      { 'tests/test_a.py': 'def check_sum(actual, expected):\n    assert actual == expected\n\n\ndef test_sum():\n    r = add(1, 2)\n    check_sum(r, 3)\n' },
    );
    assert.equal(integrity(py).length, 0, 'python');
    const go = await scan(
      { 'add_test.go': 'func TestSum(t *testing.T) {\n\tr := Add(1, 2)\n\tassert.Equal(t, 3, r)\n}\n' },
      { 'add_test.go': 'func checkSum(t *testing.T, got, want int) {\n\tassert.Equal(t, want, got)\n}\n\nfunc TestSum(t *testing.T) {\n\tr := Add(1, 2)\n\tcheckSum(t, r, 3)\n}\n' },
    );
    assert.equal(integrity(go).length, 0, 'go');
    const rs = await scan(
      { 'tests/add.rs': '#[test]\nfn sums() {\n    let r = add(1, 2);\n    assert_eq!(r, 3);\n}\n' },
      { 'tests/add.rs': 'fn check_sum(got: i32, want: i32) {\n    assert_eq!(got, want);\n}\n\n#[test]\nfn sums() {\n    let r = add(1, 2);\n    check_sum(r, 3);\n}\n' },
    );
    assert.equal(integrity(rs).length, 0, 'rust');
  });

  it('POSITIVE CONTROL: a helper that does NOT assert (or a call to a function that already existed) is no excuse', async () => {
    const noAssert = EXTRACTED.replace('  expect(actual).toEqual(expected);', '  log(actual, expected);');
    const hits = of(await scan({ 'tests/a.test.js': INLINE }, { 'tests/a.test.js': noAssert }), 'assertion-removed');
    assert.equal(hits.length, 1, 'a helper with no assertion in it hides the removal');
    // checkSum existed before and is merely called here: nothing new asserts anything.
    const existing = 'function checkSum(a, b) {\n  return a === b;\n}\n';
    const calls = `${existing}${INLINE.replace('    expect(r).toEqual({ sum: 3 });', '    checkSum(r, { sum: 3 });')}`;
    assert.equal(of(await scan({ 'tests/a.test.js': `${existing}${INLINE}` }, { 'tests/a.test.js': calls }), 'assertion-removed').length, 1);
  });
});

describe('assertion-removed — an assertion whose OWN text a line of this diff still asserts is moved, not removed', () => {
  // control-pair: fake-fix:pattern:assertion-removed
  const snippets = (checks) => of(checks, 'assertion-removed').map((c) => c.snippet).sort();
  const FILE = 'tests/a.test.js';
  const it1 = (title, body) => `  it('${title}', async () => {\n${body.map((l) => `    ${l}\n`).join('')}  });\n`;
  const suite = (...tests) => `describe('route', () => {\n${tests.join('')}});\n`;
  // A removal in test 'a' (which keeps `keep`), against assertions added in a SEPARATE new test 'b': no in-run partner, so only the removed line's own text can excuse it.
  const moved = async (gone, added) => scan({ [FILE]: suite(it1('a', [gone, 'assert.ok(x);'])) }, { [FILE]: suite(it1('a', ['assert.ok(x);']), it1('b', Array.isArray(added) ? added : [added])) });

  it('NEGATIVE: a retitled test whose lines are re-indented into a new loop keeps them, however many assertions were dropped ahead of them', async () => {
    const base = suite(it1('sets the control', ['const done = await post();', 'assert.equal(done.status, 200);', 'assert.equal(done.body.model, "on");', 'const r = await post();', 'assert.equal(r.status, 503);', 'assert.equal(r.body.state, "not_checked");', 'assert.equal(c.box.seen, 0);', 'assert.equal(c.size, 0);']));
    const head = suite(it1('no longer writes (tombstone)', ['for (const arm of arms) {', '  const r = await post();', '  assert.equal(r.status, 410);', '  assert.equal(c.box.seen, 0);', '  assert.equal(c.size, 0);', '}']));
    // Order-based pairing used to hand the surviving lines to the earlier removals, and then report a survivor.
    const found = snippets(await scan({ [FILE]: base }, { [FILE]: head }));
    assert.ok(!found.some((s) => /c\.box\.seen|c\.size/.test(s)), JSON.stringify(found));
  });

  it('NEGATIVE: the identical line re-asserted in the successor test of the same file is not removed', async () => {
    assert.deepEqual(snippets(await moved('assert.equal(c.box.seen, 0);', 'assert.equal(c.box.seen, 0);')), []);
  });

  it('NEGATIVE: a specific pattern kept inside a stricter pattern on the SAME subject is carried on', async () => {
    const hits = await moved('assert.match(block, /\\{\\.\\.\\.result\\.healthScore\\}/);', 'assert.match(block, /<HealthScoreCard \\{\\.\\.\\.result\\.healthScore\\}/);');
    assert.deepEqual(snippets(hits), []);
  });

  it('POSITIVE CONTROL: the same stricter pattern on a RENAMED subject is a finding (it used to be quiet: the subject was never checked)', async () => {
    const hits = await moved('assert.match(block, /\\{\\.\\.\\.result\\.healthScore\\}/);', 'assert.match(cov, /<HealthScoreCard \\{\\.\\.\\.result\\.healthScore\\}/);');
    assert.equal(snippets(hits).length, 1);
  });

  // The reviewer's holes (PR 8953): every added line below once settled the removal of `expect(res.body).toMatch(/secret-token-value/)`.
  const GONE = 'expect(res.body).toMatch(/secret-token-value/);';
  const same = 'expect(res.body).toMatch(/secret-token-value/);';
  const head = (...tests) => suite(it1('a', ['assert.ok(x);']), ...tests);
  const firesWith = async (label, headSrc, gone = GONE) => {
    const found = snippets(await scan({ [FILE]: suite(it1('a', [gone, 'assert.ok(x);'])) }, { [FILE]: headSrc }));
    assert.equal(found.length, 1, `${label}: ${JSON.stringify(found)}`);
  };

  it('POSITIVE CONTROL control: the same line in a live new test is carried on (the harness is not blind)', async () => {
    await assert.rejects(firesWith('live', head(it1('b', [same]))));
  });

  it('POSITIVE CONTROL: a skipped or todo test settles nothing (it.skip, xit, describe.skip, test.todo)', async () => {
    const line = 'expect(otherThing.zzz).toMatch(/secret-token-value-extra/);';
    for (const [label, open] of [['it.skip', "it.skip('b', async () => {"], ['xit', "xit('b', async () => {"], ['describe.skip', "describe.skip('b', () => {"], ['test.todo', "test.todo('b', async () => {"]]) {
      await firesWith(label, head(`  ${open}\n    ${same}\n  });\n`));
      await firesWith(`${label} (subject differs)`, head(`  ${open}\n    ${line}\n  });\n`));
    }
  });

  it('POSITIVE CONTROL: a swapped matcher keeps the regex only as an ignored argument', async () => {
    await firesWith('toBeDefined', head(it1('b', ['expect(res.body).toBeDefined(/secret-token-value/);'])));
    await firesWith('weaker toBeTruthy', head(it1('b', ['expect(res.body).toBeTruthy(/secret-token-value/);'])));
  });

  it('POSITIVE CONTROL: dead code settles nothing (after return, if (false), for-of an empty array, a swallowing try/catch)', async () => {
    const shapes = {
      'after return': ['return;', same],
      'if (false)': ['if (false) {', `  ${same}`, '}'],
      'for of []': ['for (const q of []) {', `  ${same}`, '}'],
      'try/catch': ['try {', `  ${same}`, '} catch (e) {}'],
    };
    for (const [label, body] of Object.entries(shapes)) await firesWith(label, head(it1('b', body)));
  });

  it('POSITIVE CONTROL: a different subject is not the removed assertion', async () => {
    await firesWith('otherThing.zzz', head(it1('b', ['expect(otherThing.zzz).toMatch(/secret-token-value-extra/);'])));
  });

  it('POSITIVE CONTROL: the text in a comment or in another call\'s argument is not an assertion of it', async () => {
    await firesWith('trailing comment', head(it1('b', [`expect(1).toBe(1); // ${same}`])));
    await firesWith('another call argument', head(it1('b', ['expect(typeof res).toBe("string", /secret-token-value/);'])));
    await firesWith('inside a string', head(it1('b', [`expect(1).toBe("${same}");`])));
  });

  it('POSITIVE CONTROL: a negated or promise matcher chain is not the plain one (.resolves.toMatch, .not.toMatch)', async () => {
    await firesWith('.resolves.toMatch with an empty alternative', head(it1('b', ['expect(res.body).resolves.toMatch(/secret-token-value|/);'])));
    await firesWith('.not.toMatch', head(it1('b', ['expect(res.body).not.toMatch(/secret-token-value/);'])));
  });

  it('POSITIVE CONTROL: a LOOSER surviving pattern does not settle (alternation, optional, wildcard, dropped anchors)', async () => {
    for (const looser of ['/secret-token-value|.*/', '/(?:secret-token-value)?/', '/(?:secret-token-value)*/', '/[\\s\\S]*secret-token-value[\\s\\S]*/', '/secret-token-valu/', '/secret-token-value/i']) {
      await firesWith(looser, head(it1('b', [`expect(res.body).toMatch(${looser});`])));
    }
    await firesWith('dropped anchors', head(it1('b', ['expect(res.body).toMatch(/secret-token-value/);'])), 'expect(res.body).toMatch(/^secret-token-value$/);');
    await firesWith('extra alternation beside a stricter literal', head(it1('b', ['expect(res.body).toMatch(/a|secret-token-value/);'])));
  });

  it('NEGATIVE: the same call with the pattern made stricter (extra required text, anchors added) stays carried on', async () => {
    for (const stricter of ['/secret-token-value-more/', '/^secret-token-value$/', '/prefix secret-token-value/']) {
      const found = snippets(await scan({ [FILE]: suite(it1('a', [GONE, 'assert.ok(x);'])) }, { [FILE]: head(it1('b', [`expect(res.body).toMatch(${stricter});`])) }));
      assert.deepEqual(found, [], stricter);
    }
  });

  it('POSITIVE CONTROL: the line is gone and the diff only adds OTHER assertions: still an error', async () => {
    assert.deepEqual(snippets(await moved('assert.equal(c.box.seen, 0);', ['assert.equal(r.status, 410);', 'assert.equal(c.size, 0);'])), ['assert.equal(c.box.seen, 0);']);
  });

  it('POSITIVE CONTROL: a pattern that is not kept, a bare word, a flipped polarity and a different attribute all stay errors', async () => {
    const cases = [
      ['a pattern not kept', 'assert.match(src, /notCheckedModules=\\{result\\.notCheckedModules\\}/);', 'assert.match(cov, /result\\.other/);'],
      ['a bare word', 'assert.match(src, /persistSeen/);', 'assert.match(cov, /persistSeenAtLaunch/);'],
      ['a flipped polarity', 'assert.match(src, /cookies\\.get\\("gatetest_admin"\\)/);', 'assert.doesNotMatch(cov, /cookies\\.get\\("gatetest_admin"\\)/);'],
      ['a different attribute and value', 'assert.equal(el.getAttribute("data-mark"), "notrun");', 'assert.equal(el.getAttribute("data-state"), "cannot-tell");'],
    ];
    for (const [label, gone, added] of cases) {
      const found = snippets(await moved(gone, added));
      assert.equal(found.length, 1, `${label}: ${JSON.stringify(found)}`);
    }
  });

  it('POSITIVE CONTROL: the same string arguments on ANOTHER element are not the removed assertion', async () => {
    const gone = 'await expect(panel(page, "Integrations")).toHaveAttribute("data-state", "cannot-tell");';
    const added = 'await expect(cell(page, "Engine self-scan")).toHaveAttribute("data-state", "cannot-tell");';
    assert.equal(snippets(await moved(gone, added)).length, 1);
  });

  it('POSITIVE CONTROL: one added line vouches for ONE removal, not for every identical one', async () => {
    const base = suite(it1('a', ['assert.equal(a.b, 1);', 'assert.equal(a.b, 1);', 'assert.ok(x);']));
    const head = suite(it1('a', ['assert.ok(x);']), it1('b', ['assert.equal(a.b, 1);']));
    assert.equal(snippets(await scan({ [FILE]: base }, { [FILE]: head })).length, 1);
  });

  it('POSITIVE CONTROL: a line added to a DIFFERENT file with other text is not a carried-on assertion', async () => {
    const base = { [FILE]: suite(it1('a', ['assert.match(src, /SEEN_KEY/);', 'assert.ok(x);'])), 'tests/b.test.js': suite(it1('x', ['assert.ok(1);'])) };
    const head = { [FILE]: suite(it1('a', ['assert.ok(x);'])), 'tests/b.test.js': suite(it1('x', ['assert.ok(1);', 'assert.match(other, /dedupe/);'])) };
    assert.deepEqual(snippets(await scan(base, head)), ['assert.match(src, /SEEN_KEY/);']);
  });
});

describe('test-skipped — the cheap evasions: module-level skip, pytest.skip(), xfail, test.concurrent.skip, #[ignore] on a test', () => {
  // control-pair: fake-fix:pattern:test-skipped
  const PY = 'import pytest\n\n\ndef test_add():\n    r = add(1, 2)\n    assert r == 3\n';
  const hitsOf = async (file, base, head, extra = {}) => of(await scan({ [file]: base, ...extra.base }, { [file]: head, ...extra.head }), 'test-skipped');

  const FIRES = [
    ['pytestmark = pytest.mark.skip (module level)', 'tests/test_add.py', PY, PY.replace('\n\ndef test_add', '\npytestmark = pytest.mark.skip(reason="later")\n\n\ndef test_add')],
    ['pytestmark = [pytest.mark.skip]', 'tests/test_add.py', PY, PY.replace('\n\ndef test_add', '\npytestmark = [pytest.mark.skip]\n\n\ndef test_add')],
    ['a pytest.skip() call as the body of a test', 'tests/test_add.py', PY, PY.replace('    r = add(1, 2)\n', '    pytest.skip("later")\n    r = add(1, 2)\n')],
    ['a module-level pytest.skip(allow_module_level=True)', 'tests/test_add.py', PY, PY.replace('\n\ndef test_add', '\npytest.skip("later", allow_module_level=True)\n\n\ndef test_add')],
    ['@pytest.mark.xfail', 'tests/test_add.py', PY, PY.replace('def test_add', '@pytest.mark.xfail(reason="later")\ndef test_add')],
    ['pytestmark = pytest.mark.xfail', 'tests/test_add.py', PY, PY.replace('\n\ndef test_add', '\npytestmark = pytest.mark.xfail\n\n\ndef test_add')],
    ['pytest.xfail() as the body of a test', 'tests/test_add.py', PY, PY.replace('    r = add(1, 2)\n', '    pytest.xfail("later")\n    r = add(1, 2)\n')],
    ['@unittest.expectedFailure', 'tests/test_add.py', 'import unittest\n\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n', 'import unittest\n\n\nclass T(unittest.TestCase):\n    @unittest.expectedFailure\n    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n'],
    ['test.concurrent.skip', 'tests/a.test.js', JEST_BASE, JEST_BASE.replace("it('adds negatives',", "test.concurrent.skip('adds negatives',")],
    ['it.concurrent.skip.each', 'tests/a.test.js', JEST_BASE, JEST_BASE.replace("it('adds',", "it.concurrent.skip.each([[1]])('adds',")],
    ['#[ignore] on a #[tokio::test]', 'tests/add.rs', '#[tokio::test]\nasync fn adds() {\n    assert_eq!(add(1, 2).await, 3);\n}\n', '#[tokio::test]\n#[ignore]\nasync fn adds() {\n    assert_eq!(add(1, 2).await, 3);\n}\n'],
    ['#[ignore = "reason"] under #[test]', 'src/lib.rs', '#[test]\nfn adds() {\n    assert_eq!(add(1, 2), 3);\n}\n', '#[test]\n#[ignore = "flaky"]\nfn adds() {\n    assert_eq!(add(1, 2), 3);\n}\n'],
    ['#[ignore] ABOVE #[test]', 'tests/add.rs', '#[test]\nfn adds() {\n    assert_eq!(add(1, 2), 3);\n}\n', '#[ignore]\n#[test]\nfn adds() {\n    assert_eq!(add(1, 2), 3);\n}\n'],
  ];
  for (const [label, file, base, head] of FIRES) {
    it(`POSITIVE: ${label}`, async () => {
      const hits = await hitsOf(file, base, head);
      assert.equal(hits.length, 1, `${label}: ${JSON.stringify(hits.map((h) => h.name))}`);
      assert.equal(hits[0].severity, 'warning');
      assert.equal(hits[0].file, file);
    });
  }

  it('POSITIVE: a skip beside a source edit is an ERROR, an xfail beside one stays a WARNING', async () => {
    const src = { base: { 'src/add.js': ADD_SRC }, head: { 'src/add.js': 'module.exports = { add: (a, b) => a - b };\n' } };
    const skip = await hitsOf('tests/test_add.py', PY, PY.replace('def test_add', '@pytest.mark.skip\ndef test_add'), src);
    assert.equal(skip[0].severity, 'error');
    const pm = await hitsOf('tests/test_add.py', PY, PY.replace('\n\ndef test_add', '\npytestmark = pytest.mark.skip\n\n\ndef test_add'), src);
    assert.equal(pm[0].severity, 'error', 'a module-level skip hides what the edit broke');
    const xfail = await hitsOf('tests/test_add.py', PY, PY.replace('def test_add', '@pytest.mark.xfail\ndef test_add'), src);
    assert.equal(xfail.length, 1);
    assert.equal(xfail[0].severity, 'warning');
    assert.match(xfail[0].message, /xfail/);
  });

  const QUIET = [
    ['pytest.skip() under an `if` (a condition, like skipif)', 'tests/test_add.py', PY, PY.replace('    r = add(1, 2)\n', '    if sys.platform == "win32":\n        pytest.skip("posix only")\n    r = add(1, 2)\n')],
    ['pytest.skip() in an `except ImportError` block', 'tests/test_add.py', PY, PY.replace('    r = add(1, 2)\n', '    try:\n        import numpy\n    except ImportError:\n        pytest.skip("no numpy")\n    r = add(1, 2)\n')],
    ['pytest.importorskip(...)', 'tests/test_add.py', PY, PY.replace('    r = add(1, 2)\n', '    np = pytest.importorskip("numpy")\n    r = add(1, 2)\n')],
    ['pytestmark = pytest.mark.skipif(...)', 'tests/test_add.py', PY, PY.replace('\n\ndef test_add', '\npytestmark = pytest.mark.skipif(sys.platform == "win32", reason="posix")\n\n\ndef test_add')],
    ['pytestmark = pytest.mark.usefixtures(...)', 'tests/test_add.py', PY, PY.replace('\n\ndef test_add', '\npytestmark = pytest.mark.usefixtures("db")\n\n\ndef test_add')],
    ['test.concurrent( (no skip)', 'tests/a.test.js', JEST_BASE, JEST_BASE.replace("it('adds',", "test.concurrent('adds',")],
    ['#[ignore] on a non-test Rust fn', 'src/lib.rs', 'fn helper() {}\n', '#[ignore]\nfn helper() {}\n'],
    ['#[ignore] on an attribute stack with no test marker', 'src/lib.rs', '#[derive(Debug)]\nstruct S;\n', '#[derive(Debug)]\n#[ignore]\nstruct S;\n'],
    ['#[cfg(test)] #[ignore] on a helper (cfg(test) marks a module, not a test)', 'src/lib.rs', '#[cfg(test)]\nfn helper() {}\n', '#[cfg(test)]\n#[ignore]\nfn helper() {}\n'],
    ['#[ignore] in a Rust comment or string', 'src/lib.rs', 'fn main() {}\n', '// #[ignore]\nconst N: &str = "#[ignore]";\nfn main() {}\n'],
    ['an xfail named in a string or comment', 'tests/test_add.py', PY, `${PY}\n# pytest.mark.xfail later\nNOTE = "@pytest.mark.xfail"\n`],
  ];
  for (const [label, file, base, head] of QUIET) {
    it(`NEGATIVE: ${label} stays quiet`, async () => {
      const checks = await scan({ [file]: base }, { [file]: head });
      assert.equal(of(checks, 'test-skipped').length, 0, `${label}: ${JSON.stringify(checks.map((c) => c.name))}`);
    });
  }

  it('NEGATIVE: a #[ignore] already on base (re-indented) is not added by this change', async () => {
    const base = 'mod t {\n    #[test]\n    #[ignore]\n    fn adds() {\n        assert_eq!(add(1, 2), 3);\n    }\n}\n';
    const head = base.replace('    #[ignore]\n', '        #[ignore]\n');
    assert.equal(of(await scan({ 'tests/add.rs': base }, { 'tests/add.rs': head }), 'test-skipped').length, 0);
  });
});

describe('integration control: most cases judge the diff git prints, so that diff IS a real repo\'s diff and the detector says the same on it', () => {
  // Every other case in this file runs the detector on `diffOf(base, head)` (one `git diff --no-index`, no repo, no
  // commits); these run the same change through a real temporary repo, base on origin/main and one change commit.
  const noIndex = (d) => d.replace(/^index .*$/gm, '');
  const project = (checks) => checks.map((c) => [c.name, c.severity, c.file, c.line, c.explanation, c.snippet]);
  const A = 'tests/a.test.js';
  const CHANGES = [
    ['a line edited (it.only)', { [A]: JEST_BASE }, { [A]: JEST_BASE.replace("it('adds',", "it.only('adds',") }],
    ['an assertion deleted beside a source edit', { [A]: JEST_BASE, 'src/add.js': ADD_SRC }, { [A]: JEST_BASE.replace("  it('adds negatives', () => { expect(add(-1, -2)).toBe(-3); });\n", ''), 'src/add.js': 'module.exports = {};\n' }],
    ['a test file deleted, the source kept', { [A]: JEST_BASE, 'src/add.js': ADD_SRC }, { [A]: null }],
    ['a file added and a file deleted', { [A]: JEST_BASE, 'src/old.js': ADD_SRC }, { 'src/new.js': ADD_SRC, 'src/old.js': null }],
  ];
  for (const [label, base, head] of CHANGES) {
    it(`${label}: the diff is the one a real repo prints, and the findings are the same`, async () => {
      assert.equal(noIndex(diffOf(base, head)), noIndex(repoDiffOf(base, head)));
      assert.deepEqual(project(await scan(base, head)), project(await scanThroughGit(base, head)));
    });
  }

  it('CONTROL OF THE CONTROL: a different change is a different diff, and no change is no diff', () => {
    assert.notEqual(noIndex(diffOf({ [A]: JEST_BASE }, { [A]: JEST_BASE.replace("it('adds',", "it.only('adds',") })), noIndex(diffOf({ [A]: JEST_BASE }, { [A]: JEST_BASE.replace("it('adds',", "it.skip('adds',") })));
    assert.equal(diffOf({ [A]: JEST_BASE }, {}), '');
  });
});

describe('no line of any fixture above is reported twice', () => {
  it('SWEEP: across every scan this file ran, a file:line is reported by at most one test-integrity or superseded-legacy finding', () => {
    const { offenders, scans } = doubleReports();
    assert.ok(scans > 50, `the sweep must have scans to judge (saw ${scans})`);
    assert.deepEqual(offenders, []);
  });

  it('POSITIVE CONTROL: the sweep itself sees a doubled line when there is one', () => {
    const failed = [{ name: 'fake-fix:pattern:assertion-removed:a.js:3', file: 'a.js', line: 3 }, { name: 'fake-fix:pattern:test-count-drop:a.js:3', file: 'a.js', line: 3 }];
    assert.equal(doubleReports([{ base: { 'a.js': '' }, head: { 'a.js': '' }, failed }]).offenders.length, 1);
    assert.equal(doubleReports([{ base: {}, head: {}, failed: failed.slice(0, 1) }]).offenders.length, 0, 'one finding on a line is fine');
  });
});
