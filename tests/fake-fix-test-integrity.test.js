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
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { makeTempDir } = require('./helpers/tmp-dir');
const FakeFixDetector = require('../src/modules/fake-fix-detector');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');

const SAVED_BASE_REF = process.env.GITHUB_BASE_REF;

/**
 * Commit `base` (path -> content) on main, point origin/main at it, branch,
 * commit `head` (path -> content, `null` deletes) as one change, and run the
 * detector's pattern engine on the range. Returns the failed checks.
 */
async function scan(base, head, { subject = 'Tweaks' } = {}) {
  const dir = makeTempDir('gt-ti-');
  const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const put = (files) => {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      if (content === null) { fs.rmSync(abs, { force: true }); continue; }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
    git('add', '-A');
  };
  git('init', '-q', '-b', 'main');
  put(base);
  git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-q', '-b', 'topic');
  put(head);
  git('commit', '-q', '-m', subject);
  delete process.env.GITHUB_BASE_REF;
  try {
    const config = new GateTestConfig(dir);
    config.config.modules.fakeFixDetector = { patternEngine: true, aiEngine: false };
    config._runnerOptions = { incrementalSince: 'origin/main' };
    const result = new TestResult('fakeFixDetector');
    result.start();
    await new FakeFixDetector().run(result, config);
    return result.checks.filter((c) => !c.passed);
  } finally {
    if (SAVED_BASE_REF === undefined) delete process.env.GITHUB_BASE_REF; else process.env.GITHUB_BASE_REF = SAVED_BASE_REF;
  }
}

/** Findings of one rule id, from the failed checks. */
const of = (checks, ruleId) => checks.filter((c) => c.name.startsWith(`fake-fix:pattern:${ruleId}:`));
/** Every test-integrity finding, whatever the id. */
const { TEST_INTEGRITY_RULE_IDS } = require('../src/core/rule-identity');
const integrity = (checks) => checks.filter((c) => TEST_INTEGRITY_RULE_IDS.some((id) => c.name.startsWith(`fake-fix:pattern:${id}:`)));

const JEST_BASE = [
  "const { add } = require('../src/add');",
  "describe('add', () => {",
  "  it('adds', () => { expect(add(1, 2)).toBe(3); });",
  "  it('adds negatives', () => { expect(add(-1, -2)).toBe(-3); });",
  '});',
  '',
].join('\n');
const ADD_SRC = 'module.exports = { add: (a, b) => a + b };\n';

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
// test-count-drop
// -----------------------------------------------------------------------------
describe('test-count-drop — whole tests deleted while the code under test stays is a warning', () => {
  // control-pair: fake-fix:pattern:test-count-drop
  const TWO_TESTS = [
    "describe('add', () => {",
    "  it('adds', () => {",
    '    expect(add(1, 2)).toBe(3);',
    '  });',
    "  it('adds negatives', () => {",
    '    expect(add(-1, -2)).toBe(-3);',
    '  });',
    '});',
    '',
  ].join('\n');
  const ONE_TEST = TWO_TESTS.replace("  it('adds negatives', () => {\n    expect(add(-1, -2)).toBe(-3);\n  });\n", '');
  const PY_TWO = 'def test_add():\n    assert add(1, 2) == 3\n\n\ndef test_add_negatives():\n    assert add(-1, -2) == -3\n';
  const GO_TWO = 'func TestAdd(t *testing.T) {\n\tassert.Equal(t, 3, Add(1, 2))\n}\n\nfunc TestAddNegatives(t *testing.T) {\n\tassert.Equal(t, -3, Add(-1, -2))\n}\n';
  const RS_TWO = '#[test]\nfn adds() {\n    assert_eq!(add(1, 2), 3);\n}\n\n#[test]\nfn adds_negatives() {\n    assert_eq!(add(-1, -2), -3);\n}\n';

  const FIRES = [
    ['jest: an it() block deleted', 'tests/a.test.js', TWO_TESTS, ONE_TEST, 'adds negatives'],
    ['vitest: an it() block deleted', 'tests/a.test.ts', TWO_TESTS, ONE_TEST, 'adds negatives'],
    ['python: a def test_ deleted', 'tests/test_add.py', PY_TWO, 'def test_add():\n    assert add(1, 2) == 3\n', 'test_add_negatives'],
    ['go: a func Test deleted', 'add_test.go', GO_TWO, 'func TestAdd(t *testing.T) {\n\tassert.Equal(t, 3, Add(1, 2))\n}\n', 'TestAddNegatives'],
    ['rust: a #[test] fn deleted', 'tests/add.rs', RS_TWO, '#[test]\nfn adds() {\n    assert_eq!(add(1, 2), 3);\n}\n', 'adds_negatives'],
    ['rust: the #[test] attribute removed, the fn left behind', 'tests/add.rs', RS_TWO, RS_TWO.replace('#[test]\nfn adds_negatives', 'fn adds_negatives'), 'adds_negatives'],
  ];
  for (const [label, file, base, head, name] of FIRES) {
    it(`POSITIVE: ${label}`, async () => {
      const checks = await scan({ [file]: base, 'src/add.js': ADD_SRC }, { [file]: head });
      const hits = of(checks, 'test-count-drop');
      assert.equal(hits.length, 1, `${label}: ${JSON.stringify(checks.map((c) => c.name))}`);
      assert.equal(hits[0].severity, 'warning');
      assert.equal(hits[0].file, file);
      assert.match(hits[0].message, new RegExp(name));
      assert.match(hits[0].explanation, new RegExp(`^${file.replace(/\./g, '\\.')}:\\d+ — test removed`));
      assert.equal(of(checks, 'test-block-deleted').length, 0, 'the older warning is superseded on that line, never doubled');
    });
  }

  it('POSITIVE: a deleted test FILE is ONE finding that counts its tests, while the code stays', async () => {
    const checks = await scan({ 'tests/a.test.js': TWO_TESTS, 'src/a.js': ADD_SRC }, { 'tests/a.test.js': null });
    const hits = of(checks, 'test-count-drop');
    assert.equal(hits.length, 1, JSON.stringify(checks.map((c) => c.name)));
    assert.match(hits[0].message, /2 deleted with the file/);
    assert.equal(of(checks, 'test-block-deleted').length, 0);
  });

  it('NEGATIVE: a retitled test is not a removal', async () => {
    const head = TWO_TESTS.replace("it('adds negatives'", "it('adds two negative numbers'");
    assert.equal(of(await scan({ 'tests/a.test.js': TWO_TESTS }, { 'tests/a.test.js': head }), 'test-count-drop').length, 0);
  });

  it('NEGATIVE: a test moved to another file under the same title is not a removal', async () => {
    const checks = await scan(
      { 'tests/a.test.js': TWO_TESTS, 'tests/b.test.js': "describe('b', () => {\n});\n" },
      { 'tests/a.test.js': ONE_TEST, 'tests/b.test.js': "describe('b', () => {\n  it('adds negatives', () => {\n    expect(add(-1, -2)).toBe(-3);\n  });\n});\n" },
    );
    assert.equal(of(checks, 'test-count-drop').length, 0);
  });

  it('NEGATIVE: a Python test renamed in the same edit is not a removal', async () => {
    const head = PY_TWO.replace('def test_add_negatives', 'def test_add_two_negatives');
    assert.equal(of(await scan({ 'tests/test_add.py': PY_TWO }, { 'tests/test_add.py': head }), 'test-count-drop').length, 0);
  });

  it('NEGATIVE: the test file goes WITH the code it tests', async () => {
    const checks = await scan({ 'tests/add.test.js': TWO_TESTS, 'src/add.js': ADD_SRC }, { 'tests/add.test.js': null, 'src/add.js': null });
    assert.equal(of(checks, 'test-count-drop').length, 0);
  });

  it('NEGATIVE: a Go test file deleted with its source, and a Rust one, are quiet too', async () => {
    const go = await scan({ 'add_test.go': GO_TWO, 'add.go': 'package add\n' }, { 'add_test.go': null, 'add.go': null });
    assert.equal(of(go, 'test-count-drop').length, 0);
    const rs = await scan({ 'tests/add.rs': RS_TWO, 'src/add.rs': 'pub fn add() {}\n' }, { 'tests/add.rs': null, 'src/add.rs': null });
    assert.equal(of(rs, 'test-count-drop').length, 0);
  });

  it('NEGATIVE: removing a regex .test(x) call, or an it( inside a string, is not a test removal', async () => {
    const base = "const ok = /a/.test(name);\nconst doc = \"it('x', () => {})\";\nit('keeps', () => {});\n";
    const head = "it('keeps', () => {});\n";
    assert.equal(of(await scan({ 'tests/a.test.js': base }, { 'tests/a.test.js': head }), 'test-count-drop').length, 0);
  });

  it('NEGATIVE: an it()-shaped call outside any test file, and a Python helper def, are not tests', async () => {
    const checks = await scan(
      { 'src/dsl.js': "it('x', () => {});\n", 'tests/helpers.py': 'def helper():\n    return 1\n\n\ndef test_keep():\n    assert helper() == 1\n' },
      { 'src/dsl.js': '\n', 'tests/helpers.py': 'def test_keep():\n    assert 1 == 1\n' },
    );
    assert.equal(of(checks, 'test-count-drop').length, 0);
  });
});

// -----------------------------------------------------------------------------
// exit-shortcut
// -----------------------------------------------------------------------------
describe('exit-shortcut — an early exit or a bare return ahead of the assertions is an error', () => {
  // control-pair: fake-fix:pattern:exit-shortcut
  const JS_TEST = [
    "describe('add', () => {",
    "  it('adds', () => {",
    '    const r = add(1, 2);',
    '    expect(r).toBe(3);',
    '    expect(add(2, 2)).toBe(4);',
    '  });',
    '});',
    '',
  ].join('\n');
  const withLine = (src, after, line) => src.replace(after, `${after}\n${line}`);
  const PY_TEST = 'def test_add():\n    r = add(1, 2)\n    assert r == 3\n    assert add(2, 2) == 4\n';
  const GO_TEST = 'func TestAdd(t *testing.T) {\n\tr := Add(1, 2)\n\tassert.Equal(t, 3, r)\n\tassert.Equal(t, 4, Add(2, 2))\n}\n';
  const RS_TEST = '#[test]\nfn adds() {\n    let r = add(1, 2);\n    assert_eq!(r, 3);\n    assert_eq!(add(2, 2), 4);\n}\n';

  const FIRES = [
    ['jest: process.exit(0) before the assertions', 'tests/a.test.js', JS_TEST, withLine(JS_TEST, '    const r = add(1, 2);', '    process.exit(0);')],
    ['vitest: a bare return before the assertions', 'tests/a.test.ts', JS_TEST, withLine(JS_TEST, '    const r = add(1, 2);', '    return;')],
    ['node:test: process.exit() before the assertions', 'tests/a.test.js', JS_TEST, withLine(JS_TEST, '    const r = add(1, 2);', '    process.exit();')],
    ['python: sys.exit(0) before the assertions', 'tests/test_add.py', PY_TEST, PY_TEST.replace('    r = add(1, 2)\n', '    r = add(1, 2)\n    sys.exit(0)\n')],
    ['python: a bare return before the assertions', 'tests/test_add.py', PY_TEST, PY_TEST.replace('    r = add(1, 2)\n', '    r = add(1, 2)\n    return\n')],
    ['go: os.Exit(0) before the assertions', 'add_test.go', GO_TEST, GO_TEST.replace('\tr := Add(1, 2)\n', '\tr := Add(1, 2)\n\tos.Exit(0)\n')],
    ['go: a bare return before the assertions', 'add_test.go', GO_TEST, GO_TEST.replace('\tr := Add(1, 2)\n', '\tr := Add(1, 2)\n\treturn\n')],
    ['rust: process::exit(0) before the assertions', 'tests/add.rs', RS_TEST, RS_TEST.replace('    let r = add(1, 2);\n', '    let r = add(1, 2);\n    std::process::exit(0);\n')],
    ['rust: a bare return before the assertions', 'tests/add.rs', RS_TEST, RS_TEST.replace('    let r = add(1, 2);\n', '    let r = add(1, 2);\n    return;\n')],
  ];
  for (const [label, file, base, head] of FIRES) {
    it(`POSITIVE: ${label}`, async () => {
      const hits = of(await scan({ [file]: base }, { [file]: head }), 'exit-shortcut');
      assert.equal(hits.length, 1, label);
      assert.equal(hits[0].severity, 'error');
      assert.equal(hits[0].file, file);
      assert.ok(hits[0].line >= 2);
      assert.match(hits[0].explanation, new RegExp(`^${file.replace(/\./g, '\\.')}:\\d+ — (?:early exit|bare return) `));
    });
  }

  const QUIET = [
    ['process.exit(0) as the LAST statement of a script under tests/', 'tests/fixtures/child.js', "const x = 1;\n", "const x = 1;\nconsole.error(x);\nprocess.exit(0);\n"],
    ['process.exit(1) (a failure exit) before the assertions', 'tests/a.test.js', JS_TEST, withLine(JS_TEST, '    const r = add(1, 2);', '    process.exit(1);')],
    ['a return in a helper, ahead of an assertion in the same file', 'tests/a.test.js',
      "function check(r) {\n  expect(r).toBe(3);\n}\n",
      "function check(r) {\n  if (!r) {\n    return;\n  }\n  expect(r).toBe(3);\n}\n"],
    ['a bare return inside an if block of a test', 'tests/a.test.js', JS_TEST, withLine(JS_TEST, '    const r = add(1, 2);', '    if (!r) {\n      return;\n    }')],
    ['a guard `if (!x) return;` that is not a bare return', 'tests/a.test.js', JS_TEST, withLine(JS_TEST, '    const r = add(1, 2);', '    if (!process.env.X) return;')],
    ['a bare return as the last statement of a test (nothing after it)', 'tests/a.test.js', JS_TEST.replace('    expect(add(2, 2)).toBe(4);\n', ''), JS_TEST.replace('    expect(add(2, 2)).toBe(4);\n', '    return;\n')],
    ['process.exit(0) in an afterAll hook (the block ends)', 'tests/a.test.js', JS_TEST, JS_TEST.replace('});\n', '  afterAll(() => {\n    process.exit(0);\n  });\n});\n')],
    ['os.Exit(m.Run()) in TestMain', 'main_test.go', 'func TestMain(m *testing.M) {\n\tsetup()\n}\n\nfunc TestA(t *testing.T) {\n\tassert.True(t, true)\n}\n', 'func TestMain(m *testing.M) {\n\tsetup()\n\tos.Exit(m.Run())\n}\n\nfunc TestA(t *testing.T) {\n\tassert.True(t, true)\n}\n'],
    ['sys.exit(main()) in a __main__ guard', 'tests/test_add.py', PY_TEST, `${PY_TEST}\n\nif __name__ == "__main__":\n    sys.exit(0)\n`],
    ['process.exit(0) inside a string or a comment', 'tests/a.test.js', JS_TEST, withLine(JS_TEST, '    const r = add(1, 2);', "    const doc = 'process.exit(0)'; // process.exit(0)")],
    ['an exit in production code (not a test file)', 'src/cli.js', "function main() {\n  run();\n  assert(done);\n}\n", "function main() {\n  run();\n  process.exit(0);\n  assert(done);\n}\n"],
    ['a return in a Python helper def', 'tests/test_add.py', 'def helper(x):\n    return x\n\n\ndef test_add():\n    assert helper(1) == 1\n', 'def helper(x):\n    if not x:\n        return\n    return x\n\n\ndef test_add():\n    assert helper(1) == 1\n'],
  ];
  for (const [label, file, base, head] of QUIET) {
    it(`NEGATIVE: ${label} stays quiet`, async () => {
      const checks = await scan({ [file]: base }, { [file]: head });
      assert.equal(of(checks, 'exit-shortcut').length, 0, `${label}: ${JSON.stringify(checks.map((c) => c.name))}`);
    });
  }

  it('NEGATIVE: an exit that was already there (re-indented) is not added by this change', async () => {
    const base = withLine(JS_TEST, '    const r = add(1, 2);', '    process.exit(0);');
    const head = base.replace('    process.exit(0);', '      process.exit(0);');
    assert.equal(of(await scan({ 'tests/a.test.js': base }, { 'tests/a.test.js': head }), 'exit-shortcut').length, 0);
  });
});
