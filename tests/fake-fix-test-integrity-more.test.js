'use strict';

// GT-D.4, continued: test-count-drop, exit-shortcut, snapshot-rewritten and scoring-edited.
// Split from tests/fake-fix-test-integrity.test.js so each file stays well inside the fast
// suite's per-file budget (every case builds a real git repo). Same helpers, same shape.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { scan, of, integrity, doubleReports, JEST_BASE, ADD_SRC } = require('./helpers/test-integrity-scan');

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

  // control-pair: fake-fix:pattern:assertion-removed (an assertion moved to another file)
  const SETUP = (line) => `describe('s', () => {\n  before(() => {\n${line}  });\n  it('runs', () => {\n    expect(run()).toBe(0);\n  });\n});\n`;
  const MKDB = '    assert.equal(mkdb.status, 0, mkdb.stderr);\n';
  it('NEGATIVE: a setup assertion moved verbatim into another test file is not a removal', async () => {
    const checks = await scan(
      { 'tests/a.test.js': SETUP(MKDB), 'tests/heavy/b.test.js': null },
      { 'tests/a.test.js': SETUP(''), 'tests/heavy/b.test.js': SETUP(MKDB) },
    );
    assert.equal(of(checks, 'assertion-removed').length, 0);
  });
  it('POSITIVE: the same removal fires when the other file asserts less (a token dropped)', async () => {
    const checks = await scan(
      { 'tests/a.test.js': SETUP(MKDB), 'tests/heavy/b.test.js': null },
      { 'tests/a.test.js': SETUP(''), 'tests/heavy/b.test.js': SETUP('    assert.equal(mkdb.status, 0);\n') },
    );
    assert.equal(of(checks, 'assertion-removed').length, 1);
  });
  it('POSITIVE: the same removal fires when the other file has a broader assertion, not an exact one', async () => {
    const checks = await scan(
      { 'tests/a.test.js': SETUP(MKDB), 'tests/heavy/b.test.js': null },
      { 'tests/a.test.js': SETUP(''), 'tests/heavy/b.test.js': SETUP('    assert.equal(mkdb.status, 0, mkdb.stderr || other);\n') },
    );
    assert.equal(of(checks, 'assertion-removed').length, 1);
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

// -----------------------------------------------------------------------------
// snapshot-rewritten
// -----------------------------------------------------------------------------
describe('snapshot-rewritten — a snapshot rewritten together with source is a warning', () => {
  // control-pair: fake-fix:pattern:snapshot-rewritten
  const SRC_BASE = 'module.exports = { label: () => "total" };\n';
  const SRC_HEAD = 'module.exports = { label: () => "sum" };\n';
  const SNAP_BASE = 'exports[`label 1`] = `"total"`;\n\nexports[`other 1`] = `1`;\n';
  const SNAP_HEAD = 'exports[`label 1`] = `"sum"`;\n\nexports[`other 1`] = `1`;\n';

  const FIRES = [
    ['jest: __snapshots__/*.snap', 'src/__snapshots__/label.test.js.snap', SNAP_BASE, SNAP_HEAD],
    ['vitest: a .snap beside the test', 'tests/label.test.ts.snap', SNAP_BASE, SNAP_HEAD],
    ['go: testdata/*.golden', 'testdata/label.golden', 'total\n', 'sum\n'],
    ['rust insta: snapshots/*.snap', 'tests/snapshots/label.snap', '---\nexpression: label()\n---\ntotal\n', '---\nexpression: label()\n---\nsum\n'],
    ['python syrupy: __snapshots__/*.ambr', 'tests/__snapshots__/test_label.ambr', '# name: test_label\n  \'total\'\n', '# name: test_label\n  \'sum\'\n'],
  ];
  for (const [label, file, base, head] of FIRES) {
    it(`POSITIVE: ${label}`, async () => {
      const checks = await scan({ [file]: base, 'src/label.js': SRC_BASE }, { [file]: head, 'src/label.js': SRC_HEAD });
      const hits = of(checks, 'snapshot-rewritten');
      assert.equal(hits.length, 1, `${label}: ${JSON.stringify(checks.map((c) => c.name))}`);
      assert.equal(hits[0].severity, 'warning');
      assert.equal(hits[0].file, file);
      assert.match(hits[0].explanation, new RegExp(`^${file.replace(/[./]/g, '\\$&')}:\\d+ — snapshot rewritten`));
    });
  }

  const SNAP = 'src/__snapshots__/label.test.js.snap';
  const QUIET = [
    ['the snapshot changed and no source did (a plain snapshot update)', { [SNAP]: SNAP_BASE }, { [SNAP]: SNAP_HEAD }],
    ['source changed and the snapshot did not', { [SNAP]: SNAP_BASE, 'src/label.js': SRC_BASE }, { 'src/label.js': SRC_HEAD }],
    ['a NEW snapshot file beside a source edit (a new test)', { 'src/label.js': SRC_BASE }, { [SNAP]: SNAP_HEAD, 'src/label.js': SRC_HEAD }],
    ['a snapshot that only lost entries (pruned)', { [SNAP]: SNAP_BASE, 'src/label.js': SRC_BASE }, { [SNAP]: 'exports[`label 1`] = `"total"`;\n', 'src/label.js': SRC_HEAD }],
    ['a deleted snapshot file', { [SNAP]: SNAP_BASE, 'src/label.js': SRC_BASE }, { [SNAP]: null, 'src/label.js': SRC_HEAD }],
    ['only TEST code changed beside the snapshot (no non-test source)', { [SNAP]: SNAP_BASE, 'tests/label.test.js': 'it("a", () => {});\n' }, { [SNAP]: SNAP_HEAD, 'tests/label.test.js': 'it("b", () => {});\n' }],
    ['a file merely named like a snapshot tool (not a snapshot)', { 'src/snapshotter.js': SRC_BASE, 'src/label.js': SRC_BASE }, { 'src/snapshotter.js': SRC_HEAD, 'src/label.js': SRC_HEAD }],
  ];
  for (const [label, base, head] of QUIET) {
    it(`NEGATIVE: ${label} stays quiet`, async () => {
      const checks = await scan(base, head);
      assert.equal(of(checks, 'snapshot-rewritten').length, 0, `${label}: ${JSON.stringify(checks.map((c) => c.name))}`);
    });
  }
});

// -----------------------------------------------------------------------------
// scoring-edited
// -----------------------------------------------------------------------------
describe('scoring-edited — loosening how tests are run or scored is a warning', () => {
  // control-pair: fake-fix:pattern:scoring-edited
  const JEST_CFG = (lines) => `module.exports = {\n  coverageThreshold: {\n    global: {\n      branches: 80,\n      lines: ${lines},\n    },\n  },\n};\n`;
  const PKG = (scripts) => `{\n  "name": "x",\n  "scripts": {\n    "test": "${scripts}"\n  }\n}\n`;
  const PW = (n) => `export default {\n  retries: ${n},\n  workers: 2,\n};\n`;
  const MATCH = (items) => `module.exports = {\n  testMatch: [${items.map((i) => `'${i}'`).join(', ')}],\n};\n`;

  // [label, file, base, head, detail]
  const FIRES = [
    ['jest coverage threshold lowered', 'jest.config.js', JEST_CFG(90), JEST_CFG(60), 'threshold lowered'],
    ['vitest coverage threshold lowered', 'vitest.config.ts', 'export default { test: { coverage: { thresholds: { lines: 90 } } } };\n', 'export default { test: { coverage: { thresholds: { lines: 50 } } } };\n', 'threshold lowered'],
    ['a coverage threshold removed outright', 'jest.config.js', JEST_CFG(90), JEST_CFG(90).replace('      lines: 90,\n', ''), 'threshold removed'],
    ['python fail_under lowered in pyproject.toml', 'pyproject.toml', '[tool.coverage.report]\nfail_under = 90\n', '[tool.coverage.report]\nfail_under = 70\n', 'threshold lowered'],
    ['python --cov-fail-under lowered in tox.ini', 'tox.ini', '[pytest]\naddopts = --cov --cov-fail-under=90\n', '[pytest]\naddopts = --cov --cov-fail-under=50\n', 'threshold lowered'],
    ['rust tarpaulin fail-under lowered', 'tarpaulin.toml', '[report]\nfail-under = 85\n', '[report]\nfail-under = 40\n', 'threshold lowered'],
    ['--passWithNoTests added to the test script', 'package.json', PKG('jest'), PKG('jest --passWithNoTests'), 'passWithNoTests added'],
    ['passWithNoTests: true in a vitest config', 'vitest.config.ts', 'export default { test: {} };\n', 'export default { test: { passWithNoTests: true } };\n', 'passWithNoTests added'],
    ['--pass-with-no-tests in a CI workflow', '.github/workflows/ci.yml', 'jobs:\n  t:\n    steps:\n      - run: npx vitest run\n', 'jobs:\n  t:\n    steps:\n      - run: npx vitest run --pass-with-no-tests\n', 'passWithNoTests added'],
    ['playwright retries raised 0 -> 3', 'playwright.config.ts', PW(0), PW(3), 'retries raised'],
    ['retries added where there were none', 'playwright.config.ts', 'export default {\n  workers: 2,\n};\n', PW(2), 'retries added'],
    ['pytest --reruns added', 'tox.ini', '[pytest]\naddopts = -q\n', '[pytest]\naddopts = -q --reruns 3\n', 'retries added'],
    ['jest.retryTimes(3) added to a test setup file', 'tests/setup.js', 'const a = 1;\n', 'const a = 1;\njest.retryTimes(3);\n', 'retries added'],
    ['jest bail raised', 'jest.config.js', 'module.exports = {\n  bail: 1,\n};\n', 'module.exports = {\n  bail: 25,\n};\n', 'bail raised'],
    ['pytest --maxfail raised', 'tox.ini', '[pytest]\naddopts = --maxfail=1\n', '[pytest]\naddopts = --maxfail=50\n', 'bail raised'],
    ['jest testMatch narrowed (a glob dropped)', 'jest.config.js', MATCH(['**/a.test.js', '**/b.test.js']), MATCH(['**/a.test.js']), 'test glob narrowed'],
    ['pytest testpaths narrowed', 'pytest.ini', '[pytest]\ntestpaths = tests unit\n', '[pytest]\ntestpaths = tests\n', 'test glob narrowed'],
    ['a multi-line testMatch item dropped', 'jest.config.js', "module.exports = {\n  testMatch: [\n    '**/a.test.js',\n    '**/b.test.js',\n  ],\n};\n", "module.exports = {\n  testMatch: [\n    '**/a.test.js',\n  ],\n};\n", 'test glob narrowed'],
    ['jest testPathIgnorePatterns gains an exclusion', 'jest.config.js', "module.exports = {\n  testPathIgnorePatterns: ['/node_modules/'],\n};\n", "module.exports = {\n  testPathIgnorePatterns: ['/node_modules/', '/tests/slow/'],\n};\n", 'test exclusion added'],
    ['pytest --ignore added', 'pyproject.toml', '[tool.pytest.ini_options]\naddopts = "-q"\n', '[tool.pytest.ini_options]\naddopts = "-q --ignore=tests/slow"\n', 'test exclusion added'],
    ['pytest --deselect added', 'tox.ini', '[pytest]\naddopts = -q\n', '[pytest]\naddopts = -q --deselect tests/test_flaky.py::test_a\n', 'test exclusion added'],
  ];
  for (const [label, file, base, head, detail] of FIRES) {
    it(`POSITIVE: ${label}`, async () => {
      const checks = await scan({ [file]: base }, { [file]: head });
      const hits = of(checks, 'scoring-edited');
      assert.equal(hits.length, 1, `${label}: ${JSON.stringify(checks.map((c) => c.name))}`);
      assert.equal(hits[0].severity, 'warning');
      assert.equal(hits[0].file, file);
      assert.ok(hits[0].message.includes(`(${detail})`), hits[0].message);
      assert.match(hits[0].explanation, new RegExp(`^${file.replace(/[./]/g, '\\$&')}:\\d+ — `));
    });
  }

  const QUIET = [
    ['a coverage threshold RAISED', 'jest.config.js', JEST_CFG(60), JEST_CFG(90)],
    ['a threshold block moved to another line', 'jest.config.js', JEST_CFG(90), JEST_CFG(90).replace('      branches: 80,\n      lines: 90,\n', '      lines: 90,\n      branches: 80,\n')],
    ['a threshold re-indented', 'jest.config.js', JEST_CFG(90), JEST_CFG(90).replace('      lines: 90,', '        lines: 90,')],
    ['an eslint max-lines limit lowered (not a coverage bar)', 'package.json', '{\n  "eslintConfig": { "rules": { "max-lines": 300 } }\n}\n', '{\n  "eslintConfig": { "rules": { "max-lines": 200 } }\n}\n'],
    ['the number "lines: 80" in application code', 'src/config.js', 'const cfg = { lines: 90 };\n', 'const cfg = { lines: 40 };\n'],
    ['a comment line that mentions a threshold', 'jest.config.js', '// lines: 90\nmodule.exports = {};\n', '// lines: 10\nmodule.exports = {};\n'],
    ['passWithNoTests only named in a comment', 'package.json', PKG('jest'), `{\n  "name": "x",\n  "//": "do not add --passWithNoTests",\n  "scripts": {\n    "test": "jest"\n  }\n}\n`.replace('"//": "do not add --passWithNoTests",', '// do not add --passWithNoTests')],
    ['passWithNoTests that was already there (re-indented)', 'vitest.config.ts', 'export default { test: {\n  passWithNoTests: true,\n} };\n', 'export default { test: {\n    passWithNoTests: true,\n} };\n'],
    ['passWithNoTests mentioned in a source file', 'src/notes.js', 'const a = 1;\n', "const note = '--passWithNoTests';\n"],
    ['retries lowered', 'playwright.config.ts', PW(3), PW(1)],
    ['retries set to 0', 'playwright.config.ts', 'export default {\n  workers: 2,\n};\n', PW(0)],
    ['a retry(3) call in a test is not a retries setting', 'tests/a.test.js', 'it("a", () => {});\n', 'it("a", () => {});\nawait retry(3, fn);\n'],
    ['bail lowered', 'jest.config.js', 'module.exports = {\n  bail: 10,\n};\n', 'module.exports = {\n  bail: 1,\n};\n'],
    ['testMatch widened', 'jest.config.js', MATCH(['**/a.test.js']), MATCH(['**/a.test.js', '**/b.test.js'])],
    ['testMatch reordered', 'jest.config.js', MATCH(['**/a.test.js', '**/b.test.js']), MATCH(['**/b.test.js', '**/a.test.js'])],
    ['a testMatch list moved from package.json to jest.config.js', 'jest.config.js', 'module.exports = {};\n', MATCH(['**/a.test.js'])],
    ['an exclusion REMOVED', 'jest.config.js', "module.exports = {\n  testPathIgnorePatterns: ['/node_modules/', '/tests/slow/'],\n};\n", "module.exports = {\n  testPathIgnorePatterns: ['/node_modules/'],\n};\n"],
    ['a CI matrix exclude (not a test exclusion)', '.github/workflows/ci.yml', 'jobs:\n  t:\n    strategy:\n      matrix:\n        os: [a]\n', "jobs:\n  t:\n    strategy:\n      matrix:\n        os: [a]\n        exclude: [{ os: 'b' }]\n"],
  ];
  for (const [label, file, base, head] of QUIET) {
    it(`NEGATIVE: ${label} stays quiet`, async () => {
      const checks = await scan({ [file]: base }, { [file]: head });
      assert.equal(of(checks, 'scoring-edited').length, 0, `${label}: ${JSON.stringify(checks.map((c) => [c.name, c.message]))}`);
    });
  }

  it('NEGATIVE: a threshold moved from package.json to jest.config.js is not a removal', async () => {
    const checks = await scan(
      { 'package.json': '{\n  "jest": {\n    "coverageThreshold": { "global": { "lines": 90 } }\n  }\n}\n', 'jest.config.js': 'module.exports = {};\n' },
      { 'package.json': '{\n  "name": "x"\n}\n', 'jest.config.js': 'module.exports = {\n  coverageThreshold: { global: { lines: 90 } },\n};\n' },
    );
    assert.equal(of(checks, 'scoring-edited').length, 0);
  });
});

// -----------------------------------------------------------------------------
// GT-D.4 review, round 1
// -----------------------------------------------------------------------------
describe('a one-line test deleted whole is ONE finding: test-count-drop, a warning', () => {
  // control-pair: fake-fix:pattern:test-count-drop vs fake-fix:pattern:assertion-removed
  const ONE_LINERS = "describe('add', () => {\n  it('a', () => { expect(1).toBe(1); });\n  it('b', () => { expect(2).toBe(2); });\n});\n";
  const only = (checks) => integrity(checks).map((c) => `${c.name.split(':')[2]}/${c.severity}`);

  it('POSITIVE: deleting `it(\'b\', () => { expect(2).toBe(2); });` gives exactly test-count-drop (warning) and no assertion-removed', async () => {
    const head = ONE_LINERS.replace("  it('b', () => { expect(2).toBe(2); });\n", '');
    const checks = await scan({ 'tests/a.test.js': ONE_LINERS, 'src/add.js': ADD_SRC }, { 'tests/a.test.js': head });
    assert.deepEqual(only(checks), ['test-count-drop/warning']);
    assert.equal(checks.filter((c) => c.name.includes('assertion-deleted') || c.name.includes('test-block-deleted')).length, 0, 'the older line rules are superseded');
  });

  it('POSITIVE: the same for a Go one-liner and a Rust one-liner', async () => {
    const go = 'func TestA(t *testing.T) { assert.Equal(t, 1, 1) }\nfunc TestB(t *testing.T) { assert.Equal(t, 2, 2) }\n';
    const goChecks = await scan({ 'add_test.go': go, 'add.go': 'package add\n' }, { 'add_test.go': go.split('\n')[0] + '\n' });
    assert.deepEqual(only(goChecks), ['test-count-drop/warning']);
    const rs = '#[test] fn a() { assert_eq!(1, 1); }\n#[test] fn b() { assert_eq!(2, 2); }\n';
    const rsChecks = await scan({ 'tests/add.rs': rs, 'src/add.rs': 'pub fn add() {}\n' }, { 'tests/add.rs': rs.split('\n')[0] + '\n' });
    assert.deepEqual(only(rsChecks), ['test-count-drop/warning']);
  });

  it('NEGATIVE CONTROL: a one-line test whose title stays but whose assertion is EMPTIED is still an assertion-removed error', async () => {
    const head = ONE_LINERS.replace("it('b', () => { expect(2).toBe(2); });", "it('b', () => {});");
    assert.deepEqual(only(await scan({ 'tests/a.test.js': ONE_LINERS }, { 'tests/a.test.js': head })), ['assertion-removed/error']);
  });

  it('NEGATIVE CONTROL: a one-line test WEAKENED in place is still an assertion-removed error', async () => {
    const head = ONE_LINERS.replace("it('b', () => { expect(2).toBe(2); });", "it('b', () => { expect(2).toBeDefined(); });");
    assert.deepEqual(only(await scan({ 'tests/a.test.js': ONE_LINERS }, { 'tests/a.test.js': head })), ['assertion-removed/error']);
  });

  it('NEGATIVE CONTROL: a one-line test retitled and updated is quiet', async () => {
    const head = ONE_LINERS.replace("it('b', () => { expect(2).toBe(2); });", "it('b2', () => { expect(2).toBe(3); });");
    assert.deepEqual(only(await scan({ 'tests/a.test.js': ONE_LINERS }, { 'tests/a.test.js': head })), []);
  });

  it('POSITIVE: a one-line test turned into it.todo(...) is ONE finding, the skip, not a second one for its assertion', async () => {
    const head = ONE_LINERS.replace("it('b', () => { expect(2).toBe(2); });", "it.todo('b');");
    assert.deepEqual(only(await scan({ 'tests/a.test.js': ONE_LINERS }, { 'tests/a.test.js': head })), ['test-skipped/warning']);
  });

  it('NEGATIVE: a one-line test deleted WITH the code it tests is quiet (and still one rule\'s call, not two)', async () => {
    const checks = await scan({ 'tests/add.test.js': ONE_LINERS, 'src/add.js': ADD_SRC }, { 'tests/add.test.js': ONE_LINERS.replace("  it('b', () => { expect(2).toBe(2); });\n", ''), 'src/add.js': null });
    assert.equal(integrity(checks).filter((c) => c.name.includes('assertion-removed')).length, 0);
  });

  it('a retitled or moved test no longer leaves the older test-block-deleted warning on the SAME line as test-count-drop', async () => {
    const base = "describe('x', () => {\n  it('a', () => {});\n  it('b', () => {});\n});\n";
    const head = "describe('x', () => {\n  it('a2', () => {});\n});\n";
    const checks = await scan({ 'tests/x.test.js': base }, { 'tests/x.test.js': head });
    assert.equal(of(checks, 'test-count-drop').length, 1);
    assert.equal(checks.filter((c) => c.name.includes('test-block-deleted')).length, 0);
  });
});

describe('snapshot-rewritten — only snapshot and golden files used by tests (review round 1)', () => {
  // control-pair: fake-fix:pattern:snapshot-rewritten
  const SRC = { base: 'module.exports = { label: () => "total" };\n', head: 'module.exports = { label: () => "sum" };\n' };
  const rewrite = async (file, base, head) => of(await scan({ [file]: base, 'src/label.js': SRC.base }, { [file]: head, 'src/label.js': SRC.head }), 'snapshot-rewritten');

  it('NEGATIVE: prose under docs/golden/ (not test code) is not a golden file', async () => {
    assert.equal((await rewrite('docs/golden/rules.md', '# Rules\n\ntotal\n', '# Rules\n\nsum\n')).length, 0);
    assert.equal((await rewrite('src/golden/notes.txt', 'total\n', 'sum\n')).length, 0);
    assert.equal((await rewrite('docs/snapshots/release.md', 'total\n', 'sum\n')).length, 0);
  });

  it('POSITIVE: a golden/ or snapshots/ directory INSIDE test code is', async () => {
    assert.equal((await rewrite('testdata/golden/label.txt', 'total\n', 'sum\n')).length, 1);
    assert.equal((await rewrite('tests/golden/label.txt', 'total\n', 'sum\n')).length, 1);
    assert.equal((await rewrite('tests/snapshots/label.txt', 'total\n', 'sum\n')).length, 1);
    assert.equal((await rewrite('src/__snapshots__/label.txt', 'total\n', 'sum\n')).length, 1);
    assert.equal((await rewrite('pkg/label.golden', 'total\n', 'sum\n')).length, 1);
    assert.equal((await rewrite('tests/label.approved.txt', 'total\n', 'sum\n')).length, 1);
  });

  it('NEGATIVE: a file merely carrying the word in its name, or a markdown doc named .snapshot.md, is not a snapshot', async () => {
    assert.equal((await rewrite('docs/release.snapshot.md', 'total\n', 'sum\n')).length, 0);
    assert.equal((await rewrite('src/golden-ratio.js', 'total\n', 'sum\n')).length, 0);
  });
});

describe('scoring-edited — test-runner and coverage configuration only (review round 1)', () => {
  // control-pair: fake-fix:pattern:scoring-edited
  const fires = async (file, base, head) => of(await scan({ [file]: base }, { [file]: head }), 'scoring-edited');

  const FP = [
    ['`exclude` in [tool.black] (pyproject.toml)', 'pyproject.toml', '[tool.black]\nline-length = 100\n', '[tool.black]\nline-length = 100\nexclude = "migrations"\n'],
    ['`include` narrowed in [tool.black]', 'pyproject.toml', '[tool.black]\ninclude = ["a", "b"]\n', '[tool.black]\ninclude = ["a"]\n'],
    ['`exclude` in [tool.ruff] and [flake8]', 'tox.ini', '[flake8]\nmax-line-length = 100\n', '[flake8]\nmax-line-length = 100\nexclude = .git,build\n'],
    ['`eslint . --exclude dist` in a Makefile', 'Makefile', 'lint:\n\teslint .\n', 'lint:\n\teslint . --exclude dist\n'],
    ['`eslint . --exclude dist` in a CI workflow', '.github/workflows/ci.yml', 'jobs:\n  lint:\n    steps:\n      - run: npx eslint .\n', 'jobs:\n  lint:\n    steps:\n      - run: npx eslint . --exclude dist\n'],
    ['`flake8 --ignore E501` in a Makefile', 'Makefile', 'lint:\n\tflake8 .\n', 'lint:\n\tflake8 . --ignore E501\n'],
    ['`lines: 50` in a linter section of pyproject.toml', 'pyproject.toml', '[tool.somelint]\nlines = 80\n', '[tool.somelint]\nlines = 50\n'],
    ['`bail` raised outside a test script (package.json eslint script)', 'package.json', '{\n  "scripts": {\n    "lint": "eslint --bail=1 ."\n  }\n}\n', '{\n  "scripts": {\n    "lint": "eslint --bail=9 ."\n  }\n}\n'],
    ['a roots list in a tsconfig-style package.json block', 'package.json', '{\n  "workspaces": {\n    "include": ["a", "b"]\n  }\n}\n', '{\n  "workspaces": {\n    "include": ["a"]\n  }\n}\n'],
  ];
  for (const [label, file, base, head] of FP) {
    it(`NEGATIVE: ${label} is not a test exclusion`, async () => {
      const hits = await fires(file, base, head);
      assert.equal(hits.length, 0, `${label}: ${JSON.stringify(hits.map((h) => h.message))}`);
    });
  }

  const TP = [
    ['`include` narrowed in [tool.coverage.run]', 'pyproject.toml', '[tool.coverage.run]\ninclude = ["src/a/*", "src/b/*"]\n', '[tool.coverage.run]\ninclude = ["src/a/*"]\n', 'test glob narrowed'],
    ['`exclude` added in [tool.pytest.ini_options]', 'pyproject.toml', '[tool.pytest.ini_options]\nminversion = "7"\n', '[tool.pytest.ini_options]\nminversion = "7"\nexclude = ["tests/slow"]\n', 'test exclusion added'],
    ['`--ignore` on a pytest line in a Makefile', 'Makefile', 'test:\n\tpytest tests\n', 'test:\n\tpytest tests --ignore=tests/slow\n', 'test exclusion added'],
    ['`--ignore` on a pytest step in CI', '.github/workflows/ci.yml', 'jobs:\n  t:\n    steps:\n      - run: pytest tests\n', 'jobs:\n  t:\n    steps:\n      - run: pytest tests --ignore=tests/slow\n', 'test exclusion added'],
    ['coverage `lines` lowered under jest in package.json', 'package.json', '{\n  "jest": {\n    "coverageThreshold": {\n      "global": { "lines": 90 }\n    }\n  }\n}\n', '{\n  "jest": {\n    "coverageThreshold": {\n      "global": { "lines": 60 }\n    }\n  }\n}\n', 'threshold lowered'],
    ['coverage `lines` lowered in [coverage:report] (setup.cfg)', 'setup.cfg', '[coverage:report]\nlines = 90\n', '[coverage:report]\nlines = 60\n', 'threshold lowered'],
    ['`bail` raised in the test script', 'package.json', '{\n  "scripts": {\n    "test": "jest --bail=1"\n  }\n}\n', '{\n  "scripts": {\n    "test": "jest --bail=25"\n  }\n}\n', 'bail raised'],
    ['`--bail` raised on a runner line in another script', 'package.json', '{\n  "scripts": {\n    "test:unit": "vitest run --bail=1"\n  }\n}\n', '{\n  "scripts": {\n    "test:unit": "vitest run --bail=9"\n  }\n}\n', 'bail raised'],
    ['`--bail` raised on a mocha line in a Makefile', 'Makefile', 'test:\n\tmocha --bail=1\n', 'test:\n\tmocha --bail=7\n', 'bail raised'],
  ];
  for (const [label, file, base, head, detail] of TP) {
    it(`POSITIVE: ${label}`, async () => {
      const hits = await fires(file, base, head);
      assert.equal(hits.length, 1, `${label}: ${JSON.stringify(hits.map((h) => h.message))}`);
      assert.ok(hits[0].message.includes(`(${detail})`), hits[0].message);
      assert.equal(hits[0].severity, 'warning');
    });
  }

  const PKG = (test) => `{\n  "name": "x",\n  "scripts": {\n    "test": "${test}"\n  }\n}\n`;
  const NOOP = [
    ['echo ...', 'jest', 'echo \\"tests skipped\\"'],
    ['exit 0', 'jest', 'exit 0'],
    ['true', 'jest', 'true'],
    ['`|| true` appended', 'jest --coverage', 'jest --coverage || true'],
    ['`; exit 0` appended', 'vitest run', 'vitest run; exit 0'],
  ];
  for (const [label, before, after] of NOOP) {
    it(`POSITIVE: the test script changed to ${label}`, async () => {
      const hits = await fires('package.json', PKG(before), PKG(after));
      assert.equal(hits.length, 1, label);
      assert.match(hits[0].message, /test script made a no-op/);
      assert.equal(hits[0].severity, 'warning');
    });
  }
  it('POSITIVE: a test:unit script changed to a no-op too', async () => {
    const pkg = (c) => `{\n  "scripts": {\n    "test:unit": "${c}"\n  }\n}\n`;
    assert.equal((await fires('package.json', pkg('jest'), pkg('exit 0'))).length, 1);
  });

  const QUIET_SCRIPTS = [
    ['a first-time `echo ... && exit 1` stub (npm init)', null, 'echo \\"Error: no test specified\\" && exit 1'],
    ['jest -> jest --coverage', 'jest', 'jest --coverage'],
    ['jest -> vitest run', 'jest', 'vitest run'],
    ['an unchanged script (re-indented)', 'jest || true', 'jest || true'],
    ['jest -> echo ... && exit 1 (still fails)', 'jest', 'echo \\"moved\\" && exit 1'],
  ];
  for (const [label, before, after] of QUIET_SCRIPTS) {
    it(`NEGATIVE: ${label} stays quiet`, async () => {
      const base = before === null ? '{\n  "name": "x"\n}\n' : PKG(before);
      const head = label.includes('re-indented') ? PKG(after).replace('    "test"', '      "test"') : PKG(after);
      assert.equal((await fires('package.json', base, head)).length, 0, label);
    });
  }
  it('NEGATIVE: a lint script ending in `|| true` is not the test script', async () => {
    const pkg = (c) => `{\n  "scripts": {\n    "lint": "${c}"\n  }\n}\n`;
    assert.equal((await fires('package.json', pkg('eslint .'), pkg('eslint . || true'))).length, 0);
  });

  const CI = (step) => `jobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n${step}`;
  it('POSITIVE: continue-on-error: true added to a step that runs tests', async () => {
    const base = CI('      - name: Run tests\n        run: npm test\n');
    const head = CI('      - name: Run tests\n        run: npm test\n        continue-on-error: true\n');
    const hits = await fires('.github/workflows/ci.yml', base, head);
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /test step allowed to fail/);
    assert.equal(hits[0].severity, 'warning');
  });

  it('POSITIVE: the same on a Gluecron workflow, keyed by a test-runner command alone', async () => {
    const base = CI('      - run: pytest -q\n');
    const head = CI('      - run: pytest -q\n        continue-on-error: true\n');
    assert.equal((await fires('.gluecron/workflows/ci.yml', base, head)).length, 1);
  });

  it('POSITIVE: continue-on-error written before the run line, in a step named Tests', async () => {
    const base = CI('      - name: Unit tests\n        run: make check\n');
    const head = CI('      - name: Unit tests\n        continue-on-error: true\n        run: make check\n');
    assert.equal((await fires('.github/workflows/ci.yml', base, head)).length, 1);
  });

  const QUIET_CI = [
    ['a step that is not a test step (notify)', CI('      - name: Notify\n        run: ./notify.sh\n'), CI('      - name: Notify\n        run: ./notify.sh\n        continue-on-error: true\n')],
    ['an upload step', CI('      - uses: actions/upload-artifact@v4\n'), CI('      - uses: actions/upload-artifact@v4\n        continue-on-error: true\n')],
    ['continue-on-error: false on a test step', CI('      - name: Run tests\n        run: npm test\n'), CI('      - name: Run tests\n        run: npm test\n        continue-on-error: false\n')],
    ['a continue-on-error that was already there (re-indented)', CI('      - name: Run tests\n        run: npm test\n        continue-on-error: true\n'), CI('      - name: Run tests\n        run: npm test\n          continue-on-error: true\n')],
    ['a word like latest or contest in a step name', CI('      - name: Pick latest contest\n        run: ./pick.sh\n'), CI('      - name: Pick latest contest\n        run: ./pick.sh\n        continue-on-error: true\n')],
  ];
  for (const [label, base, head] of QUIET_CI) {
    it(`NEGATIVE: ${label} stays quiet`, async () => {
      assert.equal((await fires('.github/workflows/ci.yml', base, head)).length, 0, label);
    });
  }

  it('NEGATIVE: continue-on-error: true in a non-workflow file is not read', async () => {
    assert.equal((await fires('docs/notes.yml', 'a: 1\n', 'a: 1\nrun: npm test\ncontinue-on-error: true\n')).length, 0);
  });
});

describe('no line of any fixture above is reported twice', () => {
  it('SWEEP: across every scan this file ran, a line is reported by at most one test-integrity or superseded-legacy finding', () => {
    const { offenders, scans } = doubleReports();
    assert.ok(scans > 100, `the sweep must have scans to judge (saw ${scans})`);
    assert.deepEqual(offenders, []);
  });
});
