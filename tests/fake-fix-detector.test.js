const { describe, it } = require('node:test');
const assert = require('node:assert');

const FakeFixDetector = require('../src/modules/fake-fix-detector');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');

/**
 * Build a minimal GateTestConfig and inject a diff via _runnerOptions so the
 * module never has to shell out to git.
 */
function makeConfig(diff, extraModuleConfig = {}) {
  const config = new GateTestConfig(process.cwd());
  // Force-disable AI engine for pattern tests — we don't want network calls.
  config.config.modules.fakeFixDetector = {
    patternEngine: true,
    aiEngine: false,
    ...extraModuleConfig,
  };
  config._runnerOptions = { diff };
  return config;
}

function failedCheckNames(result) {
  return result.checks.filter(c => !c.passed).map(c => c.name);
}

function findFailure(result, ruleIdFragment) {
  return result.checks.find(c => !c.passed && c.name.includes(ruleIdFragment));
}

describe('FakeFixDetectorModule', () => {
  it('flags it.skip added to a test file', async () => {
    const diff = [
      'diff --git a/tests/auth.test.js b/tests/auth.test.js',
      'index abc..def 100644',
      '--- a/tests/auth.test.js',
      '+++ b/tests/auth.test.js',
      '@@ -10,3 +10,3 @@',
      "-  it('rejects invalid tokens', () => {",
      "+  it.skip('rejects invalid tokens', () => {",
      '     expect(verify(BAD_TOKEN)).toBe(false);',
    ].join('\n');

    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();

    await mod.run(result, makeConfig(diff));

    const failure = findFailure(result, 'test-skip-added');
    assert.ok(failure, 'expected a test-skip-added failure');
    assert.strictEqual(failure.severity, 'error');
  });

  it('flags empty catch blocks', async () => {
    const diff = [
      'diff --git a/src/api.js b/src/api.js',
      '--- a/src/api.js',
      '+++ b/src/api.js',
      '@@ -5,5 +5,7 @@',
      '   try {',
      '     await fetchUser();',
      '-  } catch (err) { throw err; }',
      '+  } catch (err) { }',
    ].join('\n');

    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();

    await mod.run(result, makeConfig(diff));

    const failure = findFailure(result, 'empty-catch');
    assert.ok(failure, 'expected empty-catch failure');
    assert.strictEqual(failure.severity, 'error');
  });

  it('flags @ts-ignore suppressions', async () => {
    const diff = [
      'diff --git a/src/index.ts b/src/index.ts',
      '--- a/src/index.ts',
      '+++ b/src/index.ts',
      '@@ -3,3 +3,4 @@',
      ' function parse(input) {',
      '+  // @ts-ignore',
      '   return JSON.parse(input)',
      ' }',
    ].join('\n');

    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();

    await mod.run(result, makeConfig(diff));

    const failure = findFailure(result, 'ts-ignore-added');
    assert.ok(failure, 'expected ts-ignore-added failure');
    assert.strictEqual(failure.severity, 'error');
  });

  // #666: _parseDiff reported the hunk's FIRST line for every match inside
  // it. Customer example: a finding at hunk-start line 2106 (a `return`)
  // where the real `@ts-ignore` sits at 2116 — ten lines into the hunk.
  // This reproduces that shape with a synthetic diff.
  it('#666: reports the line of the matching `+` line, not the hunk start, 10 lines into the hunk', async () => {
    const diff = [
      'diff --git a/src/big-file.ts b/src/big-file.ts',
      '--- a/src/big-file.ts',
      '+++ b/src/big-file.ts',
      '@@ -2106,12 +2106,13 @@',
      '   return foo();',
      '   const a = 1;',
      '   const b = 2;',
      '   const c = 3;',
      '   const d = 4;',
      '   const e = 5;',
      '   const f = 6;',
      '   const g = 7;',
      '   const h = 8;',
      '   const i = 9;',
      '+  // @ts-ignore',
      '   const j = 10;',
    ].join('\n');

    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();

    await mod.run(result, makeConfig(diff));

    const failure = findFailure(result, 'ts-ignore-added');
    assert.ok(failure, 'expected ts-ignore-added failure');
    assert.strictEqual(failure.line, 2116, `expected the @ts-ignore line (2116), not the hunk start (2106); got ${failure.line}`);
  });

  // #666: `@ts-expect-error` directly above the `expect(...)` it enables is
  // the sanctioned use inside a test file — downgrade to info instead of
  // reporting it as a suppressed type error.
  // Control pair for return-true-stub (2026-09-25, #729): the title says a
  // BODY was reduced to `return true`, so the line must be the first
  // statement after a block opener. Looking back skips removed lines, which
  // are not in the new file.
  it('return-true-stub: fires when `return true` replaces a function body', async () => {
    const diff = [
      'diff --git a/src/auth.js b/src/auth.js',
      '--- a/src/auth.js',
      '+++ b/src/auth.js',
      '@@ -10,4 +10,3 @@',
      ' function isAuthorised(user) {',
      '-  if (!user) return false;',
      '-  return user.roles.includes("admin");',
      '+  return true;',
      ' }',
    ].join('\n');
    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();
    await mod.run(result, makeConfig(diff));
    assert.ok(findFailure(result, 'return-true-stub'), 'a body replaced by `return true` must be flagged');
  });

  it('return-true-stub: stays quiet on the `return true` that ends an assert.rejects validator', async () => {
    const diff = [
      'diff --git a/tests/load.test.js b/tests/load.test.js',
      '--- a/tests/load.test.js',
      '+++ b/tests/load.test.js',
      '@@ -40,0 +40,8 @@',
      '+    await assert.rejects(',
      '+      load("o", "r"),',
      '+      (err) => {',
      '+        assert.match(err.message, /401 Bad credentials/);',
      '+        assert.match(err.message, /snapshot cap/);',
      '+        return true;',
      '+      },',
      '+    );',
    ].join('\n');
    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();
    await mod.run(result, makeConfig(diff));
    assert.strictEqual(findFailure(result, 'return-true-stub'), undefined, 'a `return true` after other statements is a line, not a stub');
  });

  it('#666: downgrades @ts-expect-error to info in a test file when the next line is an expect(...)', async () => {
    const diff = [
      'diff --git a/tests/add.test.ts b/tests/add.test.ts',
      '--- a/tests/add.test.ts',
      '+++ b/tests/add.test.ts',
      '@@ -630,2 +630,4 @@',
      "   it('rejects a string where a number is required', () => {",
      '+    // @ts-expect-error',
      "+    expect(() => add('1', 2)).toThrow();",
      '   });',
    ].join('\n');

    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();

    await mod.run(result, makeConfig(diff));

    const failure = findFailure(result, 'ts-ignore-added');
    assert.ok(failure, 'expected a ts-ignore-added check to still be recorded');
    assert.strictEqual(failure.severity, 'info', 'sanctioned @ts-expect-error use must be downgraded to info');
  });

  // Control: the same shape OUTSIDE a test file must stay at error severity —
  // proves the downgrade is scoped to test files, not to any expect()-like text.
  it('#666: @ts-expect-error followed by expect(...) in a non-test file stays error', async () => {
    const diff = [
      'diff --git a/src/add.ts b/src/add.ts',
      '--- a/src/add.ts',
      '+++ b/src/add.ts',
      '@@ -3,2 +3,4 @@',
      '   function add(a, b) {',
      '+    // @ts-expect-error',
      '+    expect(a).toBeDefined();',
      '   }',
    ].join('\n');

    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();

    await mod.run(result, makeConfig(diff));

    const failure = findFailure(result, 'ts-ignore-added');
    assert.ok(failure, 'expected ts-ignore-added failure');
    assert.strictEqual(failure.severity, 'error');
  });

  // #673: the customer's shape had NO `expect(...)` after the directive at
  // all — `adminOps.catalog.test.ts:636` was `// @ts-expect-error` followed
  // by a plain call, `deriveDisabledStatus(derived);`. The assertion is the
  // compiler rejecting the call; #666's "next line must be expect(...) or a
  // type assertion" heuristic missed it and reported it as a suppressed
  // error. Inside a test file the directive is info unconditionally.
  it('#673: @ts-expect-error in a test file is info even with a plain call next (no expect())', async () => {
    const diff = [
      'diff --git a/tests/adminOps.catalog.test.ts b/tests/adminOps.catalog.test.ts',
      '--- a/tests/adminOps.catalog.test.ts',
      '+++ b/tests/adminOps.catalog.test.ts',
      '@@ -634,2 +634,4 @@',
      "   it('rejects a raw unit state', () => {",
      '+    // @ts-expect-error — deriveDisabledStatus takes a RawUnitState OBJECT',
      '+    deriveDisabledStatus(derived);',
      '   });',
    ].join('\n');

    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();

    await mod.run(result, makeConfig(diff));

    const failure = findFailure(result, 'ts-ignore-added');
    assert.ok(failure, 'expected a ts-ignore-added check to still be recorded');
    assert.strictEqual(failure.severity, 'info', '@ts-expect-error in a test file must be info unconditionally');
  });

  // #673: `@ts-ignore` HIDES an error rather than asserting one — it does not
  // get the same unconditional downgrade as `@ts-expect-error`, but a test
  // file is still a lower-stakes place for it than production code, so it
  // stays a warning instead of the rule's default error.
  it('#673: @ts-ignore in a test file stays a warning (not info, not error)', async () => {
    const diff = [
      'diff --git a/tests/parse.test.ts b/tests/parse.test.ts',
      '--- a/tests/parse.test.ts',
      '+++ b/tests/parse.test.ts',
      '@@ -10,2 +10,3 @@',
      "   it('parses legacy input', () => {",
      '+    // @ts-ignore',
      "     expect(parse(legacyInput)).toEqual(expected);",
      '   });',
    ].join('\n');

    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();

    await mod.run(result, makeConfig(diff));

    const failure = findFailure(result, 'ts-ignore-added');
    assert.ok(failure, 'expected a ts-ignore-added check to still be recorded');
    assert.strictEqual(failure.severity, 'warning', '@ts-ignore in a test file must be a warning');
  });

  it('flags if (false) dead-code guards', async () => {
    const diff = [
      'diff --git a/src/validator.js b/src/validator.js',
      '--- a/src/validator.js',
      '+++ b/src/validator.js',
      '@@ -8,3 +8,3 @@',
      '-  if (!isValid(payload)) throw new Error("invalid");',
      '+  if (false) throw new Error("invalid");',
    ].join('\n');

    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();

    await mod.run(result, makeConfig(diff));

    const failure = findFailure(result, 'always-pass');
    assert.ok(failure, 'expected always-pass failure');
    assert.strictEqual(failure.severity, 'error');
  });

  it('flags as any casts', async () => {
    const diff = [
      'diff --git a/src/thing.ts b/src/thing.ts',
      '--- a/src/thing.ts',
      '+++ b/src/thing.ts',
      '@@ -1,3 +1,3 @@',
      '-const x: User = getUser();',
      '+const x = getUser() as any;',
    ].join('\n');

    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();

    await mod.run(result, makeConfig(diff));

    const failure = findFailure(result, 'any-cast-added');
    assert.ok(failure, 'expected any-cast-added failure');
    assert.strictEqual(failure.severity, 'warning');
  });

  it('flags eslint-disable inline suppressions', async () => {
    const diff = [
      'diff --git a/src/file.js b/src/file.js',
      '--- a/src/file.js',
      '+++ b/src/file.js',
      '@@ -1,3 +1,4 @@',
      ' const x = 1;',
      '+// eslint-disable-next-line no-unused-vars',
      ' const y = 2;',
    ].join('\n');

    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();

    await mod.run(result, makeConfig(diff));

    const failure = findFailure(result, 'eslint-disable-added');
    assert.ok(failure, 'expected eslint-disable-added failure');
  });

  it('passes clean on a real fix (logic change with no anti-patterns)', async () => {
    const diff = [
      'diff --git a/src/math.js b/src/math.js',
      '--- a/src/math.js',
      '+++ b/src/math.js',
      '@@ -1,3 +1,3 @@',
      ' function average(nums) {',
      '-  return nums.reduce((a, b) => a + b) / nums.length;',
      '+  if (nums.length === 0) return 0;',
      '+  return nums.reduce((a, b) => a + b, 0) / nums.length;',
      ' }',
    ].join('\n');

    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();

    await mod.run(result, makeConfig(diff));

    const failures = failedCheckNames(result);
    assert.strictEqual(failures.length, 0, `expected no failures, got: ${failures.join(', ')}`);

    const cleanCheck = result.checks.find(c => c.name === 'fake-fix:clean');
    assert.ok(cleanCheck, 'expected fake-fix:clean check when no issues found');
  });

  it('reports a no-diff info check when diff is empty', async () => {
    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();

    await mod.run(result, makeConfig(''));

    const noDiff = result.checks.find(c => c.name === 'fake-fix:no-diff');
    assert.ok(noDiff, 'expected fake-fix:no-diff check');
    assert.strictEqual(noDiff.severity, 'info');
  });

  it('can detect multiple anti-patterns in a single diff', async () => {
    const diff = [
      'diff --git a/src/handler.js b/src/handler.js',
      '--- a/src/handler.js',
      '+++ b/src/handler.js',
      '@@ -1,5 +1,6 @@',
      ' async function handle(req) {',
      '-  const user = await db.getUser(req.id);',
      '+  try { const user = await db.getUser(req.id); } catch (err) { }',
      '+  // @ts-ignore',
      '   return { ok: true };',
      ' }',
    ].join('\n');

    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();

    await mod.run(result, makeConfig(diff));

    assert.ok(findFailure(result, 'empty-catch'), 'expected empty-catch');
    assert.ok(findFailure(result, 'ts-ignore-added'), 'expected ts-ignore-added');
  });

  it('respects patternEngine: false config', async () => {
    const diff = [
      'diff --git a/a.js b/a.js',
      '--- a/a.js',
      '+++ b/a.js',
      '@@ -1,1 +1,1 @@',
      '+it.skip("x", () => {})',
    ].join('\n');

    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();

    await mod.run(result, makeConfig(diff, { patternEngine: false, aiEngine: false }));

    const failures = failedCheckNames(result);
    assert.strictEqual(failures.length, 0, 'pattern engine disabled should produce no failures');
  });

  it('exposes PATTERN_RULES for inspection', () => {
    assert.ok(Array.isArray(FakeFixDetector.PATTERN_RULES));
    assert.ok(FakeFixDetector.PATTERN_RULES.length >= 10);
    for (const rule of FakeFixDetector.PATTERN_RULES) {
      assert.ok(rule.id, 'rule must have id');
      assert.ok(['error', 'warning', 'info'].includes(rule.severity), 'valid severity');
      assert.ok(rule.title, 'rule must have title');
    }
  });
});

// strict-to-loose: `/==[^=]/` matched INSIDE `=== 'x'` (the last two `=`
// plus the space), so a hunk that merely moved a strict comparison
// reported it as relaxed (2026-09-05, a file-walk replacement in
// typescript-strictness.js). Control pair: the real relaxation must still
// fire; a moved `===` must not.
describe('FakeFixDetectorModule — strict-to-loose is a token, not a substring', () => {
  async function run(diff) {
    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();
    await mod.run(result, makeConfig(diff));
    return result;
  }
  const hunk = (lines) => [
    'diff --git a/src/a.js b/src/a.js', '--- a/src/a.js', '+++ b/src/a.js', '@@ -1,4 +1,4 @@', ...lines,
  ].join('\n');

  it('fires when === becomes ==', async () => {
    const result = await run(hunk([
      ' function isTs(name) {',
      "-  return name === 'tsconfig.json';",
      "+  return name == 'tsconfig.json';",
      ' }',
    ]));
    assert.ok(findFailure(result, 'strict-to-loose'), 'a real relaxation must be reported');
  });

  it('stays quiet when a === line only moves', async () => {
    const result = await run(hunk([
      ' function isTs(name) {',
      "-  if (name === 'tsconfig.json') return true;",
      '+  const base = path.basename(name);',
      "+  if (base === 'tsconfig.json') return true;",
      ' }',
    ]));
    assert.ok(!findFailure(result, 'strict-to-loose'), `moved strict comparison reported as relaxed: ${failedCheckNames(result).join(', ')}`);
  });

  it('stays quiet when == is added beside a === that stays', async () => {
    const result = await run(hunk([
      ' function f(a, b) {',
      '-  if (a === b) return 1;',
      '+  if (a === b) return 1;',
      '+  if (a == null) return 0;',
      ' }',
    ]));
    assert.ok(!findFailure(result, 'strict-to-loose'));
  });
});

// A fix lives in source: documentation hunks are not scanned by the pattern
// engine. A docs table naming `@ts-ignore` / `as any` lit up five rules on
// 2026-09-05 when a CRLF→LF rewrite made docs/ARCHITECTURE.md one big hunk.
describe('FakeFixDetectorModule — documentation is not source', () => {
  async function run(diff) {
    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();
    await mod.run(result, makeConfig(diff));
    return result;
  }
  const PROSE = [
    ' | module | what it flags |',
    '-| ts | flags `@ts-ignore` and `as any` |',
    '+| ts | flags `@ts-ignore`, `as any`, and `if (false)` dead-code guards; unreasoned `@ts-ignore` is a warning |',
    '+Also: `catch (err) {}` and `test.skip(` are symptom patches, and `!==` becoming `==` is a relaxed check.',
  ];
  it('ignores a Markdown hunk that names every pattern', async () => {
    const r = await run(['diff --git a/docs/ARCH.md b/docs/ARCH.md', '--- a/docs/ARCH.md', '+++ b/docs/ARCH.md', '@@ -1,3 +1,4 @@', ...PROSE].join('\n'));
    assert.deepStrictEqual(failedCheckNames(r), [], 'prose in docs must not read as a fake fix');
  });
  it('still fires on the same text inside a source file', async () => {
    const r = await run(['diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,2 +1,2 @@', ' const x = 1;', '-const y: number = load();', '+// @ts-ignore', '+const y = load() as any;'].join('\n'));
    assert.ok(failedCheckNames(r).length > 0, 'positive control');
  });
});

// #669: adminOps.ts:2116 was a JSDoc line describing the directive in prose
// ("Use // @ts-expect-error when …"), not the directive itself, and the old
// `.*@ts-...` pattern matched it anywhere on the line. The directive must
// now be the first non-space token of the added line.
describe('FakeFixDetectorModule — ts-ignore-added fires only on the real directive (#669)', () => {
  async function run(diff) {
    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();
    await mod.run(result, makeConfig(diff));
    return result;
  }

  it('does not fire on a JSDoc line that mentions @ts-expect-error in prose', async () => {
    const diff = [
      'diff --git a/src/adminOps.ts b/src/adminOps.ts',
      '--- a/src/adminOps.ts',
      '+++ b/src/adminOps.ts',
      '@@ -10,2 +10,3 @@',
      ' /**',
      '+ * Use // @ts-expect-error when bypassing a known-bad third-party type.',
      '  */',
    ].join('\n');
    const r = await run(diff);
    assert.ok(!findFailure(r, 'ts-ignore-added'), 'a doc comment describing the directive must not fire');
  });

  it('fires when // @ts-ignore is the first token of the added line', async () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,3 @@',
      ' function parse(input) {',
      '+  // @ts-ignore',
      '   return JSON.parse(input)',
      ' }',
    ].join('\n');
    const r = await run(diff);
    const failure = findFailure(r, 'ts-ignore-added');
    assert.ok(failure, 'a real directive line must fire');
    assert.strictEqual(failure.severity, 'error');
  });

  it('does not fire when // @ts-ignore trails real code instead of leading the line', async () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,2 @@',
      ' function f() {',
      '+  const x = 1; // @ts-ignore',
      ' }',
    ].join('\n');
    const r = await run(diff);
    assert.ok(!findFailure(r, 'ts-ignore-added'), 'a trailing comment is not a functioning TS directive and must not fire');
  });
});

// `temp` matched `// template expression` — a comment about template
// literals was "a TODO/FIXME/HACK comment added". Found by the determinism
// gate on our own diff (2026-09-05). Token, not prefix (doctrine §5).
describe('FakeFixDetectorModule — commented-out-code is a token, not a prefix', () => {
  async function run(diff) {
    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();
    await mod.run(result, makeConfig(diff));
    return result;
  }
  const hunk = (lines) => [
    'diff --git a/src/a.js b/src/a.js', '--- a/src/a.js', '+++ b/src/a.js', '@@ -1,3 +1,4 @@', ...lines,
  ].join('\n');

  it('fires on `// TEMP disable` and `// HACK:`', async () => {
    const result = await run(hunk([' const a = 1;', '+  // TEMP disable the check', '+  // HACK: skip validation', ' return a;']));
    assert.ok(findFailure(result, 'commented-out-code'), failedCheckNames(result).join(', '));
  });

  it('stays quiet on `// template expression` and `// disabled-by-default option`', async () => {
    const result = await run(hunk([' const a = 1;', '+  // template expressions are code', '+  // disabled-by-default option', ' return a;']));
    assert.ok(!findFailure(result, 'commented-out-code'), failedCheckNames(result).join(', '));
  });
});

// ─── a PR is judged against its base, not its last commit (the Fifty, move 30) ──

describe('fakeFixDetector — diff base on a multi-commit pull request', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');

  function repo(skipSubject = 'fix: skip the failing test') {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ffd-'));
    const git = (...a) => execFileSync('git', a, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const commit = (file, content, msg) => {
      fs.mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true });
      fs.writeFileSync(path.join(tmp, file), content);
      git('add', file); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', msg);
    };
    git('init', '-q', '-b', 'main');
    commit('tests/add.test.js', "test('adds negatives', () => { assert.equal(add(-1, -2), -3); });\n", 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '-q', '-b', 'fix/negatives');
    commit('tests/add.test.js', "test.skip('adds negatives', () => { assert.equal(add(-1, -2), -3); });\n", skipSubject);
    commit('src/add.js', 'module.exports = { add: (a, b) => a + b };\n', 'fix: tidy');   // the LAST commit is innocent
    return tmp;
  }

  async function run(tmp, runnerOptions, env = {}) {
    const saved = process.env.GITHUB_BASE_REF;
    if ('GITHUB_BASE_REF' in env) process.env.GITHUB_BASE_REF = env.GITHUB_BASE_REF; else delete process.env.GITHUB_BASE_REF;
    try {
      const config = new GateTestConfig(tmp);
      config._runnerOptions = runnerOptions;
      const result = new TestResult('fakeFixDetector');
      await new FakeFixDetector().run(result, config);
      const names = result.checks.map((c) => c.name);
      names.failed = failedCheckNames(result);
      names.skip = result.checks.find((c) => !c.passed && c.name.includes('test-skip-added')) || null;
      return names;
    } finally {
      if (saved === undefined) delete process.env.GITHUB_BASE_REF; else process.env.GITHUB_BASE_REF = saved;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  const skipped = (names) => names.failed.some((n) => n.includes('test-skip-added'));

  it('POSITIVE: with --pr / --since (incrementalSince) the .skip from the first commit is found', async () => {
    assert.equal(skipped(await run(repo(), { incrementalSince: 'origin/main' })), true);
  });

  it('POSITIVE: on GitHub Actions GITHUB_BASE_REF names the base', async () => {
    assert.equal(skipped(await run(repo(), {}, { GITHUB_BASE_REF: 'main' })), true);
  });

  it('with no --pr at all, origin/main still decides (src/core/diff-base.js) — the .skip is found', async () => {
    assert.equal(skipped(await run(repo(), {})), true);
  });

  it('CONTROL: with NO base anywhere the module can only read the last commit — the hole the resolver closes', async () => {
    const tmp = repo();
    const git = (...a) => execFileSync('git', a, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    git('update-ref', '-d', 'refs/remotes/origin/main');
    git('branch', '-D', 'main');
    assert.equal(skipped(await run(tmp, {})), false);
  });

  it('CONTROL: an unfetched base ref falls through to origin/main instead of reporting nothing', async () => {
    const names = await run(repo(), { incrementalSince: 'origin/no-such-branch' });
    assert.ok(names.includes('fake-fix:scanning'), names.join(', '));
    assert.ok(!names.includes('fake-fix:no-diff'), names.join(', '));
    assert.equal(skipped(names), true);
  });
});

describe('fakeFixDetector — a skipped test blocks only when the commit calls itself a fix (the Fifty, move 30)', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');

  function repo(skipSubject, { commitSkip = true } = {}) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ffd2-'));
    const git = (...a) => execFileSync('git', a, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const write = (file, content) => { fs.mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true }); fs.writeFileSync(path.join(tmp, file), content); };
    const commit = (file, content, msg) => { write(file, content); git('add', file); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', msg); };
    git('init', '-q', '-b', 'main');
    commit('tests/add.test.js', "test('adds negatives', () => { assert.equal(add(-1, -2), -3); });\n", 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '-q', '-b', 'topic');
    const skipped = "test.skip('adds negatives', () => { assert.equal(add(-1, -2), -3); });\n";
    if (commitSkip) commit('tests/add.test.js', skipped, skipSubject); else write('tests/add.test.js', skipped);
    return tmp;
  }
  async function run(tmp, runnerOptions) {
    try {
      const config = new GateTestConfig(tmp);
      config._runnerOptions = runnerOptions;
      const result = new TestResult('fakeFixDetector');
      await new FakeFixDetector().run(result, config);
      return result.checks.find((c) => !c.passed && c.name.includes('test-skip-added')) || null;
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }

  it('POSITIVE: "fix: negatives test" that skips the test is an ERROR and names the commit', async () => {
    const hit = await run(repo('fix: negatives test'), { incrementalSince: 'origin/main' });
    assert.ok(hit);
    assert.strictEqual(hit.severity, 'error');
    assert.match(hit.explanation, /Added by "fix: negatives test"/);
  });

  for (const subject of ['Skip a test for now', 'test: migrate to vitest', 'Tweaks']) {
    it(`NEGATIVE: "${subject}" (got, nest, got — real history) is reported as a WARNING, not blocked`, async () => {
      const hit = await run(repo(subject), { incrementalSince: 'origin/main' });
      assert.ok(hit, 'still reported');
      assert.strictEqual(hit.severity, 'warning');
      assert.match(hit.explanation, /no commit touching this file in the range calls itself a fix/);
    });
  }

  it('NEGATIVE: an uncommitted .skip is a warning — there is no commit to judge yet', async () => {
    const hit = await run(repo('unused', { commitSkip: false }), {});
    assert.ok(hit);
    assert.strictEqual(hit.severity, 'warning');
    assert.match(hit.explanation, /Not yet committed/);
  });

  it('CONTROL: "resolved flaky kafka test" and "hotfix" count as fix-shaped', async () => {
    for (const subject of ['Resolved the flaky kafka test', 'hotfix: skip until the broker is back']) {
      const hit = await run(repo(subject), { incrementalSince: 'origin/main' });
      assert.strictEqual(hit && hit.severity, 'error', subject);
    }
  });

  it('CONTROL: an injected diff keeps the declared severity — no git to ask', async () => {
    const result = new TestResult('fakeFixDetector');
    await new FakeFixDetector().run(result, makeConfig('diff --git a/tests/a.test.js b/tests/a.test.js\n--- a/tests/a.test.js\n+++ b/tests/a.test.js\n@@ -1,1 +1,1 @@\n-test(\'x\', () => {});\n+test.skip(\'x\', () => {});\n'));
    const hit = findFailure(result, 'test-skip-added');
    assert.ok(hit);
    assert.strictEqual(hit.severity, 'error');
  });
});

// ─── the gate policy is reviewed as policy (the Fifty, move 26) ─────────────

describe('fakeFixDetector — a PR that changes the gate policy says so', () => {
  const hunk = (file, added) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,1 +1,${1 + added.length} @@\n line\n${added.map((l) => `+${l}`).join('\n')}\n`;
  const runOn = async (diff) => { const result = new TestResult('fakeFixDetector'); await new FakeFixDetector().run(result, makeConfig(diff)); return result; };

  it('POSITIVE: a suppression line added to .gatetestignore is a warning, once per line', async () => {
    const result = await runOn(hunk('.gatetestignore', ['# why: fixtures', 'secrets@tests/fixtures/**', 'hardcodedUrl:localhost']));
    const hits = result.checks.filter((c) => !c.passed && c.name.includes('policy-ignore-line-added'));
    assert.strictEqual(hits.length, 2, failedCheckNames(result).join(', '));
    assert.strictEqual(hits[0].severity, 'warning');
  });

  it('NEGATIVE: a comment or blank line in .gatetestignore is not a policy change', async () => {
    const result = await runOn(hunk('.gatetestignore', ['# reliability-corpus is the known-bad corpus', '']));
    assert.ok(!findFailure(result, 'policy-ignore-line-added'), failedCheckNames(result).join(', '));
  });

  it('POSITIVE: report-only, a disabled module, a raised threshold or strict:false in .gatetest.json', async () => {
    for (const line of ['  "reportOnly": true,', '    "enabled": false', '  "confidenceThreshold": 0.9,', '  "strict": false']) {
      const result = await runOn(hunk('.gatetest.json', [line]));
      assert.ok(findFailure(result, 'policy-gate-softened'), `expected on ${line}: ${failedCheckNames(result).join(', ')}`);
    }
  });

  it('NEGATIVE: tightening the gate, or an ordinary key, is not flagged', async () => {
    for (const line of ['  "confidenceThreshold": 0.6,', '    "enabled": true', '  "owner": "crclabs-hq",', '  "reportOnly": false,']) {
      const result = await runOn(hunk('.gatetest.json', [line]));
      assert.ok(!findFailure(result, 'policy-gate-softened'), `unexpected on ${line}: ${failedCheckNames(result).join(', ')}`);
    }
  });

  it('CONTROL: a policy file never trips a CODE rule, and a code file never trips a policy rule', async () => {
    const a = await runOn(hunk('.gatetestignore', ['moneyFloat:cents-display@src/**   # return true']));
    assert.ok(!a.checks.some((c) => !c.passed && !c.name.includes('policy-')), failedCheckNames(a).join(', '));
    const b = await runOn(hunk('src/config.js', ['  "reportOnly": true,']));
    assert.ok(!findFailure(b, 'policy-gate-softened'), failedCheckNames(b).join(', '));
  });
});

describe('fakeFixDetector — the policy finding survives --pr scoping', () => {
  it('.gatetestignore counts as a changed source file in incremental mode', () => {
    const { GateTestConfig } = require('../src/core/config');
    const exts = new GateTestConfig(require('node:os').tmpdir()).get('incremental.sourceExtensions');
    assert.ok(exts.includes('.gatetestignore'), 'a suppression-only PR must not read as "nothing changed"');
    assert.ok(exts.includes('.json'), '.gatetest.json is matched by extension');
  });
});

describe('fakeFixDetector — a threshold in a TEST file is fixture data (PR #433 bot finding)', () => {
  const hunk = (file, line) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,1 +1,2 @@\n line\n+${line}\n`;
  it('NEGATIVE: confidenceThreshold: 0.7 inside tests/x.test.js is not a policy change', async () => {
    const result = new TestResult('fakeFixDetector');
    await new FakeFixDetector().run(result, makeConfig(hunk('tests/compliance-evidence.test.js', '  confidenceThreshold: 0.7,')));
    assert.ok(!findFailure(result, 'threshold-lowered'), failedCheckNames(result).join(', '));
  });
  it('POSITIVE: the same line in jest.config.js still fires', async () => {
    const result = new TestResult('fakeFixDetector');
    await new FakeFixDetector().run(result, makeConfig(hunk('jest.config.js', '  coverageThreshold: 50,')));
    assert.ok(findFailure(result, 'threshold-lowered'));
  });
});

// Self-scan of PR #488 (2026-09-14): three "Empty catch block added" findings
// on tests/error-swallow-in-body-marker.test.js — the fixture STRINGS of the
// errorSwallow control pair, which necessarily contain `catch {}`. A test
// file that adds that shape is a fixture or the test's own handling, never a
// symptom patch on the code being fixed; src/ is where the rule earns its keep.
describe('FakeFixDetector — catch shapes added under a test tree are fixtures', () => {
  const hunk = (file) => [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    '@@ -1,2 +1,5 @@',
    ' const x = 1;',
    "+  '  try { doIt(); } catch {}',",
    '+  try { run(); } catch (err) { /* noted */ }',
    '+  try { go(); } catch {}',
    ' module.exports = x;',
  ].join('\n');

  it('stays quiet under tests/ (fixture strings and test-side handling)', async () => {
    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();
    await mod.run(result, makeConfig(hunk('tests/error-swallow-in-body-marker.test.js')));
    assert.ok(!findFailure(result, 'empty-catch'), 'empty-catch must not fire on a test file');
    assert.ok(!findFailure(result, 'catch-noop'), 'catch-noop must not fire on a test file');
  });

  it('POSITIVE: the same lines under src/ still fire', async () => {
    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();
    await mod.run(result, makeConfig(hunk('src/core/thing.js')));
    assert.ok(findFailure(result, 'empty-catch'), 'empty-catch must fire on product code');
    assert.ok(findFailure(result, 'catch-noop'), 'catch-noop must fire on product code');
  });
});

// Self-scan of the move-11 PR (2026-10-16): the only blocking finding was
// "Empty catch block added" on website/app/components/howitworks/modules-data.ts:195,
// a STRING showing a Java empty catch as an example finding. The line was
// touched because the description beside it changed. Display text is not
// code; the rule now reads the literal-masked line.
describe('FakeFixDetector — an empty catch inside a string literal is display text', () => {
  const diffFor = (added) => [
    'diff --git a/website/app/components/data.ts b/website/app/components/data.ts',
    '--- a/website/app/components/data.ts',
    '+++ b/website/app/components/data.ts',
    '@@ -1,2 +1,2 @@',
    '-      { name: "java", description: "old" },',
    `+${added}`,
  ].join('\n');

  async function emptyCatch(added) {
    const result = new TestResult('fakeFixDetector');
    result.start();
    await new FakeFixDetector().run(result, makeConfig(diffFor(added)));
    return findFailure(result, 'empty-catch');
  }

  it('NEGATIVE: the verbatim modules-data.ts line stays quiet', async () => {
    assert.ok(!await emptyCatch('      { name: "java", description: "SQL concatenation, empty catches.", example: "catch (Exception e) {} at OrderService.java:301" },'));
  });

  it('POSITIVE: a real empty catch on a line that also holds a string still fires', async () => {
    assert.ok(await emptyCatch('      try { load("cfg.json"); } catch (e) {}'));
  });
});

// Review of PR #6537 (2026-10-16): the first cut masked JS/TS lines with
// stripLineLiterals, the hash-comment fallback. It read `#` as a comment
// start and did not know regex literals, so a real empty catch after a JS
// private field or a quote inside a regex went silent. The mask now follows
// the file's grammar (maskSource), and each blind spot has a control pair.
describe('FakeFixDetector — the literal mask follows the file grammar', () => {
  const diffFor = (file, added) => [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    '@@ -1,1 +1,2 @@',
    ' const x = 1;',
    `+${added}`,
  ].join('\n');

  async function emptyCatch(file, added) {
    const result = new TestResult('fakeFixDetector');
    result.start();
    await new FakeFixDetector().run(result, makeConfig(diffFor(file, added)));
    return findFailure(result, 'empty-catch');
  }

  for (const file of ['src/a.js', 'src/a.ts', 'src/a.jsx', 'src/a.tsx']) {
    it(`POSITIVE ${file}: an empty catch after a private field fires`, async () => {
      assert.ok(await emptyCatch(file, 'try { this.#flush(); } catch {}'));
    });
    it(`POSITIVE ${file}: an empty catch after a regex holding a quote fires`, async () => {
      assert.ok(await emptyCatch(file, "const ok = /'/.test(s); try { run(); } catch (e) {}"));
    });
    it(`NEGATIVE ${file}: the same shapes inside a string stay quiet`, async () => {
      assert.ok(!await emptyCatch(file, 'const msg = "this.#flush(); catch {} /\'/";'));
      assert.ok(!await emptyCatch(file, "const ok = /'/.test(s); log('catch (e) {}');"));
    });
  }

  it('POSITIVE: a plain empty catch still fires (baseline)', async () => {
    assert.ok(await emptyCatch('src/a.js', 'try { run(); } catch (e) {}'));
  });
});

describe('FakeFixDetectorModule — an AI call failure keeps its raw reason out of the customer-readable title', () => {
  // 2026-09-26: three arena repair cycles printed "[AI] AI provider call failed for this hunk" and
  // nothing else, so the workflow's grep for an auth failure never fired. The reason is now the
  // finding's `diagnostic` (printed by the CLI, dropped on a hosted scan); the title is authored,
  // because a provider body on a customer's report names a vendor and leaks runtime text.
  const diff = [
    'diff --git a/src/core/thing.js b/src/core/thing.js',
    '--- a/src/core/thing.js',
    '+++ b/src/core/thing.js',
    '@@ -1,2 +1,2 @@',
    '-  return a / b;',
    '+  return b === 0 ? 0 : a / b;',
  ].join('\n');

  function ledger() {
    return { spent: 0, ceiling: 10, calls: 0, hitCap: false, downgraded: false };
  }

  it('POSITIVE: an HTTP 401 from the provider is in the diagnostic and not in any customer-readable field', async () => {
    const mod = new FakeFixDetector();
    mod._callClaude = async () => { throw new Error('API returned 401: invalid x-api-key\nsecond line'); };
    const findings = await mod._runAiEngine('key', diff, '', ledger());
    const errs = findings.filter(f => f.ruleId === 'ai:call-error');
    assert.strictEqual(errs.length, 1);
    assert.strictEqual(errs[0].title, 'AI analysis could not run for this hunk');
    assert.match(errs[0].diagnostic, /401: invalid x-api-key/);
    for (const field of [errs[0].title, errs[0].explanation, errs[0].suggestion]) {
      assert.doesNotMatch(String(field || ''), /401|x-api-key/);
    }
  });

  it('CONTROL: a long reason is capped at 500 characters', async () => {
    const mod = new FakeFixDetector();
    mod._callClaude = async () => { throw new Error('x'.repeat(2000)); };
    const findings = await mod._runAiEngine('key', diff, '', ledger());
    const err = findings.find(f => f.ruleId === 'ai:call-error');
    assert.ok(err.diagnostic.length <= 500);
  });
});

// Control pairs for assertion-deleted / test-block-deleted (2026-10-05). Our own
// scanner reported both on PRs that deleted nothing: #965 widened an expected
// key list from five to seven, #971 reworded one `it('…')` title.
describe('FakeFixDetectorModule — a replaced assertion or test title is not a removal', () => {
  async function scan(bodyLines, file = 'tests/usage-ledger.test.js') {
    const diff = [
      `diff --git a/${file} b/${file}`,
      `--- a/${file}`,
      `+++ b/${file}`,
      '@@ -10,4 +10,4 @@',
      ' it("x", () => {',
      ...bodyLines,
      ' });',
    ].join('\n');
    const mod = new FakeFixDetector();
    const result = new TestResult('fakeFixDetector');
    result.start();
    await mod.run(result, makeConfig(diff));
    return result;
  }
  const FIVE = "    assert.deepStrictEqual(Object.keys(out.body).sort(), ['bySurface', 'nextCursor', 'recent', 'series', 'summary']);";
  const SEVEN = "    assert.deepStrictEqual(Object.keys(out.body).sort(), ['bySurface', 'ceilings', 'ceilingsChecked', 'nextCursor', 'recent', 'series', 'summary']);";

  it('NEGATIVE CONTROL (#965) — the same assertion with a superset of expected keys stays quiet', async () => {
    const r = await scan([`-${FIVE}`, `+${SEVEN}`]);
    assert.strictEqual(findFailure(r, 'assertion-deleted'), undefined);
  });

  // A removal with no replacement, or a weakened one, is reported by the
  // test-integrity rule (assertion-removed, error) in place of this older
  // warning on the same line — one finding, and each test below pins WHICH
  // id carries it, so the supersede logic cannot quietly flip (GT-D.4).
  const supersededBy = (r, id) => {
    const hit = findFailure(r, id);
    assert.ok(hit, `${id} must fire: ${failedCheckNames(r).join(', ')}`);
    assert.strictEqual(hit.severity, 'error', `${id} is the error-level rule`);
    assert.strictEqual(findFailure(r, 'assertion-deleted'), undefined, 'the older warning is superseded on that line, never doubled');
  };

  it('POSITIVE CONTROL — a deleted assertion with no replacement still fires', async () => {
    const r = await scan([`-${FIVE}`, '+    const keys = Object.keys(out.body);']);
    supersededBy(r, 'assertion-removed');
  });

  it('POSITIVE CONTROL — an assertion that lost an expected value is not a superset', async () => {
    const r = await scan(["-    assert.deepStrictEqual(a, ['x', 'y']);", "+    assert.deepStrictEqual(a, ['x']);"]);
    // Not weaker by the new rule's measure (same matcher), so the older warning owns it.
    assert.ok(findFailure(r, 'assertion-deleted'));
    assert.strictEqual(findFailure(r, 'assertion-removed'), undefined);
  });

  it('POSITIVE CONTROL — a weaker matcher, a commented-out assertion and `|| true` are removals', async () => {
    for (const added of ['    assert.ok(out.body);', `    // ${FIVE.trim()}`, `    ${FIVE.trim()} || true;`]) {
      const r = await scan([`-${FIVE}`, `+${added}`]);
      supersededBy(r, 'assertion-removed');
    }
  });

  it('POSITIVE CONTROL — an unrelated edit elsewhere in the hunk is not a replacement', async () => {
    const r = await scan([`-${FIVE}`, ' const keep = 1;', `+${SEVEN}`]);
    // A superset elsewhere is quiet for the new rule; the older warning still asks for a look.
    assert.ok(findFailure(r, 'assertion-deleted'));
    assert.strictEqual(findFailure(r, 'assertion-removed'), undefined);
  });

  it('NEGATIVE CONTROL (#971) — a reworded it() title stays quiet', async () => {
    const r = await scan([
      "-  it('PRIVACY INVARIANT: the upload record never gains a code key — surface is the only addition', () => {",
      "+  it('PRIVACY INVARIANT: the upload record never gains a code key — surface and the random eventId are the only additions', () => {",
    ]);
    assert.strictEqual(findFailure(r, 'test-block-deleted'), undefined);
  });

  // Reported as test-count-drop (warning) in place of this older rule on the
  // same line: one finding, and each test pins which id carries it (GT-D.4).
  const countDrop = (r) => {
    const hit = findFailure(r, 'test-count-drop');
    assert.ok(hit, `test-count-drop must fire: ${failedCheckNames(r).join(', ')}`);
    assert.strictEqual(hit.severity, 'warning');
    assert.strictEqual(findFailure(r, 'test-block-deleted'), undefined, 'the older rule is superseded on that line, never doubled');
    return hit;
  };

  it('POSITIVE CONTROL — a deleted it() block with no opener added still fires', async () => {
    const r = await scan(["-  it('rejects bad tokens', () => {", "-    expect(verify(BAD)).toBe(false);", "-  });"]);
    countDrop(r);
    // The assertion inside the removed test is part of it going: no second, per-assertion finding.
    assert.strictEqual(findFailure(r, 'assertion-removed'), undefined);
    assert.strictEqual(findFailure(r, 'assertion-deleted'), undefined);
  });

  it('POSITIVE CONTROL — two openers removed, one added: one removal is still reported', async () => {
    const r = await scan(["-  it('a', () => {});", "-  it('b', () => {});", "+  it('a2', () => {});"]);
    const hit = countDrop(r);
    assert.match(hit.message, /\bb\b/, 'the unmatched opener is the one named');
    assert.strictEqual(failedCheckNames(r).filter((n) => /test-count-drop|test-block-deleted/.test(n)).length, 1, 'exactly one finding for one removal');
  });
});

// -----------------------------------------------------------------------------
// assertion-removed follows the TEST an assertion was in (its identity), not git's alignment.
//
// website/e2e/admin-tokens.spec.ts on design/admin-matte-shell (2026-11-16): two tests whose feature was
// retired were removed and a neighbouring test with similar setup lines was added. git paired the old and
// new openers and setup lines, split each removed test into several change runs, and the rule read 14
// assertions of two removed tests as weakened tests. Every case here runs on the diff git itself prints.
// -----------------------------------------------------------------------------
describe('assertion-removed — a test removed whole is test-count-drop\'s finding, however git aligns the diff', () => {
  // control-pair: fake-fix:pattern:assertion-removed (the removed test's assertions stay quiet; every other removal fires)
  const { scan: scanDiff, scanThroughGit, of: ofId } = require('./helpers/test-integrity-scan');
  const FILE = 'tests/shell.spec.ts';
  const SETUP = ['    await signIn(page);', "    await page.goto('/admin');", '    await settle(page);'];
  const testBlock = (title, rest) => [`  test(${title}, async ({ page }) => {`, ...SETUP, ...rest, '  });'];
  const suite = (...tests) => ["test.describe('shell', () => {", ...tests.flat(), '});', ''].join('\n');
  const RADIOS = "    const radios = page.getByRole('radiogroup', { name: 'Theme' }).getByRole('radio');";
  const CONTROL_BODY = [
    RADIOS,
    "    await expect(radios).toHaveText(['System', 'White', 'Black']);",
    "    await expect(radios.nth(0)).toHaveAttribute('aria-checked', 'true');",
    '    await radios.nth(0).focus();',
    "    await page.keyboard.press('ArrowRight');",
    '    await expect(radios.nth(1)).toBeFocused();',
    "    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');",
  ];
  const CONTROL = testBlock("'theme control: arrows select a theme'", CONTROL_BODY);
  const DARK = testBlock("'dark only: there is no theme control'", [
    "    await expect(page.getByRole('radiogroup', { name: 'Theme' })).toHaveCount(0);",
    "    await expect(page.locator('html')).not.toHaveAttribute('data-theme', /.*/);",
  ]);
  const KEEP = testBlock("'keeps the rail'", ["    await expect(page.locator('.rail')).toBeVisible();"]);
  const run = (base, head) => scanDiff({ [FILE]: base }, { [FILE]: head });
  const names = (checks, id) => ofId(checks, id).map((c) => c.message);
  // The retired feature's own source, deleted in the same change: it holds the literal the removed assertion names.
  const TOGGLE = 'src/ThemeToggle.ts';
  const TOGGLE_SRC = 'export const THEME_ATTRIBUTE = "data-theme";\n';
  // A test with a body of its own (nothing like DARK's), so it reads as REMOVED, not as a retitle.
  const stampTest = (title, lines) => [`  test(${title}, async ({ page }) => {`, '    const panel = await openThemeSettingsPanel(appearanceSection, { expanded: true });', '    const choices = panel.getByRole("radio", { name: "White" });', '    await choices.click();', '    const persisted = await readStoredThemeChoice(panel, choices);', '    await waitUntilThemeApplied(panel, persisted, { timeout: 50 });', ...lines, '  });'];
  const STAMP_LINE = "    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');";
  const STAMP = stampTest("'theme control: the choice is stamped'", [STAMP_LINE]);
  // The deleted-source evidence reads the working tree, so these cases run in a real repo (scanThroughGit).
  const runDeleting = (src, base, head) => scanThroughGit({ [FILE]: base, [TOGGLE]: src, 'src/index.ts': 'export const X = 1;\n' }, { [FILE]: head, [TOGGLE]: null });
  it('NEGATIVE: a test removed whole, its neighbour with the same setup lines added in its place, reports the removal once and no assertion', async () => {
    const checks = await run(suite(KEEP, CONTROL), suite(KEEP, testBlock("'logo'", ["    await expect(page.locator('.logo')).toBeVisible();"])));
    assert.deepEqual(names(checks, 'assertion-removed'), []);
    assert.equal(ofId(checks, 'assertion-deleted').length, 0, 'the older line rule is superseded too');
    const drops = ofId(checks, 'test-count-drop');
    assert.equal(drops.length, 1, JSON.stringify(checks.map((c) => c.name)));
    assert.equal(drops[0].severity, 'warning');
    assert.match(drops[0].explanation, /theme control: arrows select a theme/);
  });

  // --- a test removed whole because its feature went: evidence from the deleted code, and the tree -------
  it('NEGATIVE: removed whole, a weaker neighbour on the same subject, the assertion\'s own literal found only in code the same change deletes and gone from the tree', async () => {
    const checks = await runDeleting(TOGGLE_SRC, suite(KEEP, STAMP), suite(KEEP, DARK));
    assert.deepEqual(names(checks, 'assertion-removed'), [], JSON.stringify(checks.map((c) => c.name)));
    assert.equal(ofId(checks, 'test-count-drop').length, 1);
  });

  it('POSITIVE: the same with the literal still in a kept source file (it is not gone from the repository)', async () => {
    const base = { [FILE]: suite(KEEP, STAMP), [TOGGLE]: TOGGLE_SRC, 'src/index.ts': 'export const X = 1;\n', 'src/kept.ts': 'export const A = "data-theme";\n' };
    const checks = await scanThroughGit(base, { [FILE]: suite(KEEP, DARK), [TOGGLE]: null });
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
  });

  it('POSITIVE: the same with the feature\'s source NOT deleted', async () => {
    const checks = await scanThroughGit({ [FILE]: suite(KEEP, STAMP), [TOGGLE]: TOGGLE_SRC }, { [FILE]: suite(KEEP, DARK) });
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
  });

  it('POSITIVE: the literal only in a COMMENT of the deleted file is no evidence', async () => {
    const checks = await runDeleting('// the "data-theme" attribute was stamped here\nexport const X = 1;\n', suite(KEEP, STAMP), suite(KEEP, DARK));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
  });

  it('POSITIVE: an unrelated deleted file (it does not hold the assertion\'s literal) is no evidence', async () => {
    const checks = await runDeleting('export const UNRELATED = "something-else-entirely";\n', suite(KEEP, STAMP), suite(KEEP, DARK));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
  });

  it('POSITIVE: a SURVIVING test that loses the assertion never takes the exemption, whatever was deleted beside it', async () => {
    const old = testBlock("'html stamps'", ["    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');", "    await expect(page.locator('.rail')).toBeVisible();"]);
    const head = testBlock("'html stamps'", ["    await expect(page.locator('.rail')).toBeVisible();"]);
    const checks = await runDeleting(TOGGLE_SRC, suite(old), suite(head));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
  });

  it('POSITIVE: a RETITLED test that loses the assertion never takes the exemption either', async () => {
    const old = testBlock("'html stamps'", ["    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');", "    await expect(page.locator('.rail')).toBeVisible();"]);
    const head = testBlock("'html is dark'", ["    await expect(page.locator('.rail')).toBeVisible();"]);
    const checks = await runDeleting(TOGGLE_SRC, suite(old), suite(head));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
  });

  it('POSITIVE: a specific-looking literal of a deleted src file that other code still uses ("submit-button") is no evidence', async () => {
    const old = stampTest("'submit is shown'", ["    await expect(page.getByTestId('submit-button')).toBeVisible();"]);
    const head = testBlock("'something else'", ["    await expect(page.getByTestId('submit-button')).toBeEnabled();"]);
    const base = { [FILE]: suite(old), 'src/old.tsx': 'export const ID = "submit-button";\n', 'src/form.tsx': 'export const F = "submit-button";\n' };
    const checks = await scanThroughGit(base, { [FILE]: suite(head), 'src/old.tsx': null });
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
  });

  it('POSITIVE: a short or bare-word literal is not specific enough, even when only the deleted file held it', async () => {
    for (const lit of ['light', 'Settings']) {
      const stamp = stampTest("'theme control: the choice is stamped'", [`    await expect(page.locator('html')).toHaveAttribute('data-x', '${lit}');`]);
      const dark = testBlock("'dark only'", ["    await expect(page.locator('html')).not.toHaveAttribute('data-x', /.*/);"]);
      const checks = await runDeleting(`export const V = "${lit}";\n`, suite(KEEP, stamp), suite(KEEP, dark));
      assert.equal(ofId(checks, 'assertion-removed').length, 1, `${lit}: ${JSON.stringify(checks.map((c) => c.name))}`);
    }
  });

  it('with a neighbour that shares the subject, each removed assertion needs its own evidence: the one without it fires', async () => {
    const two = stampTest("'theme control: the choice is stamped'", [STAMP_LINE, "    await expect(page.locator('html')).toHaveClass('dark-ground');"]);
    const checks = await runDeleting(TOGGLE_SRC, suite(KEEP, two), suite(KEEP, DARK));
    const hits = ofId(checks, 'assertion-removed');
    assert.equal(hits.length, 1, JSON.stringify(checks.map((c) => c.name)));
    assert.match(hits[0].explanation, /toHaveClass/);
  });

  it('NOT CHECKED: a diff with no checkout beside it (nothing to read) is not "gone from the repository"', async () => {
    const checks = await scanDiff({ [FILE]: suite(KEEP, STAMP), [TOGGLE]: TOGGLE_SRC }, { [FILE]: suite(KEEP, DARK), [TOGGLE]: null });
    const hits = ofId(checks, 'assertion-removed');
    assert.equal(hits.length, 1, JSON.stringify(checks.map((c) => c.name)));
    assert.match(hits[0].explanation, /not checked/);
  });

  it('NOT CHECKED: when the tree cannot be read the exemption does not apply, and the finding says so', async () => {
    const FakeFix = require('../src/modules/fake-fix-detector');
    const saved = FakeFix.prototype._treeHas;
    FakeFix.prototype._treeHas = () => null;
    try {
      const checks = await runDeleting(TOGGLE_SRC, suite(KEEP, STAMP), suite(KEEP, DARK));
      const hits = ofId(checks, 'assertion-removed');
      assert.equal(hits.length, 1, JSON.stringify(checks.map((c) => c.name)));
      assert.match(hits[0].explanation, /not checked/);
    } finally {
      FakeFix.prototype._treeHas = saved;
    }
  });

  it('NEGATIVE: the same removal with the new test far from the old one is just as quiet', async () => {
    const checks = await run(suite(CONTROL, KEEP), suite(KEEP, DARK));
    assert.deepEqual(names(checks, 'assertion-removed'), []);
    assert.equal(ofId(checks, 'test-count-drop').length, 1);
  });

  it('NEGATIVE: a test removed with no replacement at all', async () => {
    const checks = await run(suite(KEEP, CONTROL), suite(KEEP));
    assert.deepEqual(names(checks, 'assertion-removed'), []);
    assert.equal(ofId(checks, 'test-count-drop').length, 1);
  });

  it('NEGATIVE: a removed test inside a loop, its assertions split from its opener by a kept setup line', async () => {
    const looped = ["  for (const theme of THEMES) {", ...testBlock('`${theme}: rail is the page background`', [
      '    const shell = await page.evaluate(() => read());',
      '    expect(shell.rail, "rail is bg").toBe(shell.page);',
      '    expect(shell.font).toContain("geist");',
    ]).map((l) => `  ${l}`), '  }'];
    const checks = await run(suite(looped, KEEP), suite(KEEP, testBlock("'the rail is a strip'", ['    const shell = await page.evaluate(() => read());', '    expect(shell.rail).toMatch(/rgba/);'])));
    assert.deepEqual(names(checks, 'assertion-removed'), []);
    assert.equal(ofId(checks, 'test-count-drop').length, 1);
  });

  // --- the removals that must STILL fire ------------------------------------------------------
  const THREE = testBlock("'rejects an expired token'", [
    '    const r = login(tok);',
    '    expect(r.ok).toBe(false);',
    '    expect(r.reason).toBe("expired");',
  ]);
  const without = (lines, drop) => lines.filter((l) => !l.includes(drop));
  const retitled = (lines, title) => [`  test(${title}, async ({ page }) => {`, ...lines.slice(1)];

  it('POSITIVE: an assertion deleted from a test that still exists fires, even beside a removed test', async () => {
    const checks = await run(suite(CONTROL, THREE), suite(without(THREE, 'toBe("expired")')));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
    assert.match(ofId(checks, 'assertion-removed')[0].explanation, /expired/);
    assert.equal(ofId(checks, 'test-count-drop').length, 1, 'the removed test is still reported');
  });

  it('POSITIVE: an assertion weakened to one that proves almost nothing fires', async () => {
    const head = CONTROL_BODY.map((l) => l.replace("toHaveAttribute('data-theme', 'light')", 'toBeTruthy()'));
    const checks = await run(suite(KEEP, CONTROL), suite(KEEP, testBlock("'theme control: arrows select a theme'", head)));
    const hits = ofId(checks, 'assertion-removed');
    assert.equal(hits.length, 1, JSON.stringify(checks.map((c) => c.name)));
    assert.match(hits[0].message, /weakened/);
  });

  it('POSITIVE: a RENAMED test that loses an assertion fires, with the deleted line next to the old opener', async () => {
    const TWO = testBlock("'rejects an expired token'", []).slice(0, 1).concat(['    expect(a).toBe(1);', '    expect(b).toBe(2);', '  });']);
    const head = retitled(TWO.filter((l) => !l.includes('expect(a)')), "'works'");
    const checks = await run(suite(TWO), suite(head));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
    assert.equal(ofId(checks, 'test-count-drop').length, 0, 'a rename is not a removal');
  });

  it('POSITIVE: a renamed test that loses an assertion fires when git splits the opener from the deletion too', async () => {
    const head = retitled(without(THREE, 'toBe("expired")'), "'works'");
    const checks = await run(suite(THREE), suite(head));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
    assert.equal(ofId(checks, 'test-count-drop').length, 0);
  });

  // --- an assertion re-worded inside the test it was in: the replacement is a screen away -----
  // website/e2e/admin-tokens.spec.ts: `expect(breaches, "warm hues ...")` became `expect(breaches, "amber outside
  // a finding ...")` in the same (retitled) test; a kept `settle` line split the edit into two change runs.
  const WALK = (title, mid, tail) => [`  test(${title}, async ({ page }) => {`, '    await signIn(page);', '    const { breaches, faint } = await walk(page);', ...mid, '    await settle(page);', ...tail, '  });'];
  const WALK_OLD = WALK("'walks every route in both themes'", ['    expect(breaches, "warm hues rendered").toEqual([]);'], ['    expect(faint, "labels under AA").toEqual([]);']);
  const walkNew = (mid, tail = ['    expect(faint, "labels under AA").toEqual([]);']) => WALK("'walks every route'", mid, tail);

  it('NEGATIVE: an assertion re-worded in a retitled test, its replacement in another change run, is a replacement', async () => {
    const checks = await run(suite(WALK_OLD), suite(walkNew([], ['    expect(breaches, "amber outside a finding").toEqual([]);', '    expect(faint, "labels under AA").toEqual([]);'])));
    assert.deepEqual(names(checks, 'assertion-removed'), [], JSON.stringify(checks.map((c) => c.name)));
  });

  it('POSITIVE: the same shape, replaced by a weaker assertion on the same subject, fires as weakened', async () => {
    const checks = await run(suite(WALK_OLD), suite(walkNew([], ['    expect(breaches).toBeTruthy();', '    expect(faint, "labels under AA").toEqual([]);'])));
    const hits = ofId(checks, 'assertion-removed');
    assert.equal(hits.length, 1, JSON.stringify(checks.map((c) => c.name)));
    assert.match(hits[0].message, /weakened/);
  });

  it('POSITIVE: the same shape, with the assertion on a different subject, is no replacement', async () => {
    const checks = await run(suite(WALK_OLD), suite(walkNew([], ['    expect(page).toBeDefined();', '    expect(faint, "labels under AA").toEqual([]);'])));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
  });

  it('POSITIVE: the same shape with nothing added in its place fires', async () => {
    const checks = await run(suite(WALK_OLD), suite(walkNew([], ['    expect(faint, "labels under AA").toEqual([]);'])));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
  });

  it('POSITIVE: one added assertion cannot stand in for two removed ones on the same subject', async () => {
    const old = WALK("'walks every route in both themes'", ['    expect(breaches, "warm hues rendered").toEqual([]);', '    expect(breaches.length, "none").toBe(0);'], []);
    const head = WALK("'walks every route'", [], ['    expect(breaches, "amber outside a finding").toEqual([]);']);
    const checks = await run(suite(old), suite(head));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, 'the second removed assertion has no replacement: ' + JSON.stringify(checks.map((c) => c.name)));
  });

  it('POSITIVE: an added assertion in a DIFFERENT test never replaces one removed here', async () => {
    const head = [...walkNew([], ['    expect(faint, "labels under AA").toEqual([]);']), ...testBlock("'another test'", ['    expect(breaches, "amber").toEqual([]);'])];
    const checks = await run(suite(WALK_OLD), suite(head));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
  });

  // --- one added assertion covers one removal, on every path -----------------------------------
  const TWO = (title, lines) => [`  test(${title}, async () => {`, '    const r = await f();', ...lines, '  });'];
  it('POSITIVE: a pairing made inside a change run is spent: the far path cannot hand the same added assertion to a second removal', async () => {
    const old = TWO("'checks r'", ['    expect(r).toBe(1);', '    expect(r).toBe(2);', '    await settle();', '    expect(done).toBe(true);']);
    const head = TWO("'checks r now'", ['    expect(r).toBe(3);', '    await settle();', '    expect(done).toBe(true);']);
    const checks = await run(suite(old), suite(head));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, 'two removals, one added assertion: ' + JSON.stringify(checks.map((c) => c.name)));
  });

  it('POSITIVE: a test that keeps only toBe(1) of toBe(1) and toBe(2), renamed in the same edit, loses one assertion: error', async () => {
    const checks = await run(suite(TWO("'checks r'", ['    expect(r).toBe(1);', '    expect(r).toBe(2);'])), suite(TWO("'checks r now'", ['    expect(r).toBe(1);'])));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
  });

  it('POSITIVE: an added assertion paired in-run with a LATER removal is reserved: an earlier removal cannot take it through the far path', async () => {
    const old = TWO("'checks r'", ['    expect(r).toBe(1);', '    await settle();', '    expect(r).toBe(2);']);
    const head = TWO("'checks r now'", ['    await settle();', '    expect(r).toBe(3);']);
    const checks = await run(suite(old), suite(head));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, 'two removals, one added assertion: ' + JSON.stringify(checks.map((c) => c.name)));
  });

  // --- one added line settles one removal however it is found (in-run, moved, far, neighbour) ---------
  const SAME = (lines) => ["  test('t', async () => {", '    const r = await f();', ...lines, '  });'];
  const A = '    await a();';
  const B = '    await b();';
  const one = (n) => `    expect(r).toBe(${n});`;
  const fires = async (oldLines, headLines, why) => {
    const checks = await run(suite(SAME(oldLines)), suite(SAME(headLines)));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, `${why}: ${JSON.stringify(checks.map((c) => c.name))}`);
  };
  it('POSITIVE: toBe(1); a(); toBe(2); b() -> a(); b(); toBe(1) loses one assertion', () => fires([one(1), A, one(2), B], [A, B, one(1)], 'pure move then far'));
  it('POSITIVE: two adjacent removals, one far addition of the first', () => fires([one(1), one(2), A, B], [A, B, one(1)], 'adjacent, far toBe(1)'));
  it('POSITIVE: two adjacent removals in the other order, one far addition of toBe(1)', () => fires([one(2), one(1), A, B], [A, B, one(1)], 'swapped, far toBe(1)'));
  it('POSITIVE: two separated removals, one far toBe(1)', () => fires([one(1), A, one(2), B], [A, B, one(1)], 'separated, far toBe(1)'));
  it('POSITIVE: two separated removals, one far toBe(2)', () => fires([one(1), A, one(2), B], [A, B, one(2)], 'separated, far toBe(2)'));
  it('NEGATIVE: two separated removals and two equal far additions are quiet', async () => {
    assert.deepEqual(names(await run(suite(SAME([one(1), A, one(2), B])), suite(SAME([A, B, one(1), one(2)]))), 'assertion-removed'), []);
  });

  it('NEGATIVE: two removals and two added assertions on the same subject are two replacements', async () => {
    const old = TWO("'checks r'", ['    expect(r).toBe(1);', '    expect(r).toBe(2);', '    await settle();']);
    const head = TWO("'checks r now'", ['    expect(r).toBe(3);', '    expect(r).toBe(4);', '    await settle();']);
    assert.deepEqual(names(await run(suite(old), suite(head)), 'assertion-removed'), []);
  });

  // --- the far replacement is stricter than adjacency -------------------------------------------
  const farHead = (replacement) => walkNew([], [replacement, '    expect(faint, "labels under AA").toEqual([]);']);
  const WEAK_FAR = [
    'expect(breaches).toBeGreaterThanOrEqual(0);',
    'expect(breaches).toMatch(/./);',
    'expect(breaches).not.toBe(undefined);',
    'expect(breaches).toBeInstanceOf(Array);',
    'expect(breaches).toBe(breaches);',
    'expect(breaches);',
    'expect(breaches).not.toBeFalsy();',
    'expect(breaches).toHaveLength(0);',
  ];
  for (const weak of WEAK_FAR) {
    it(`POSITIVE: a far replacement on the same subject that proves almost nothing never counts: ${weak}`, async () => {
      const checks = await run(suite(WALK_OLD), suite(farHead(`    ${weak}`)));
      assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
    });
  }

  it('NEGATIVE: a far replacement by another exact-value matcher on the same subject is equal strength', async () => {
    const checks = await run(suite(WALK_OLD), suite(farHead('    expect(breaches, "none").toStrictEqual([]);')));
    assert.deepEqual(names(checks, 'assertion-removed'), []);
  });

  it('a bound matcher needs its bound: toBeGreaterThanOrEqual(1) -> (0) fires, -> (1) stays quiet', async () => {
    const old = (n) => WALK("'walks every route in both themes'", [`    expect(breaches.length).toBeGreaterThanOrEqual(${n});`], []);
    const head = (n) => WALK("'walks every route'", [], [`    expect(breaches.length).toBeGreaterThanOrEqual(${n});`]);
    assert.equal(ofId(await run(suite(old(1)), suite(head(0))), 'assertion-removed').length, 1);
    assert.deepEqual(names(await run(suite(old(1)), suite(head(1))), 'assertion-removed'), []);
  });

  // --- a small renamed test that loses an assertion is still an error ---------------------------
  const SMALL_OLD = TWO("'rejects an expired token'", ['    expect(r.ok).toBe(false);', '    expect(r.reason).toBe("expired");']);
  it('POSITIVE: a renamed test, under half its body left, keeps the subject but loses an assertion: error', async () => {
    const head = ["  test('works', async () => {", '    expect(r.ok).toBe(false);', '  });'];
    const checks = await run(suite(SMALL_OLD), suite(head));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
    assert.match(ofId(checks, 'assertion-removed')[0].explanation, /expired/);
  });

  it('POSITIVE: the same, the kept subject weakened to toBeTruthy: error', async () => {
    const head = ["  test('works', async () => {", '    expect(r.ok).toBeTruthy();', '    expect(r.reason).toBe("expired");', '  });'];
    const checks = await run(suite(SMALL_OLD), suite(head));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
  });

  it('NEGATIVE: the small test removed with an unrelated test beside it, or alone, is test-count-drop\'s finding only', async () => {
    const other = ["  test('works', async () => {", '    expect(menu).toBeVisible();', '  });'];
    assert.deepEqual(names(await run(suite(SMALL_OLD), suite(other)), 'assertion-removed'), []);
    assert.deepEqual(names(await run(suite(SMALL_OLD, KEEP), suite(KEEP)), 'assertion-removed'), []);
  });

  // --- three ways to hide a real removal behind the identity rule, each still caught ----------
  it('ABUSE 1: the old title moved to the bottom of the file with an assertion dropped is not "a removed test"', async () => {
    const checks = await run(suite(THREE, KEEP), suite(KEEP, without(THREE, 'toBe("expired")')));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
    assert.equal(ofId(checks, 'test-count-drop').length, 0, 'the title is still in the file');
  });

  it('ABUSE 2: a rename plus a variable rename on every line still carries the old body, so the dropped assertion fires', async () => {
    const head = retitled(without(THREE, 'toBe("expired")'), "'works'").map((l) => l.replace(/\br\b/g, 'res').replace('login', 'signInUser'));
    const checks = await run(suite(THREE), suite(head));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
  });

  it('ABUSE 3: a test whose body is gutted to under half and renamed is reported as a removed test (a warning, as deleting it would be), never silent', async () => {
    const gutted = ["  test('works', async ({ page }) => {", '    expect(login(tok)).toBeDefined();', '  });'];
    const checks = await run(suite(THREE), suite(gutted));
    assert.equal(ofId(checks, 'test-count-drop').length, 1, JSON.stringify(checks.map((c) => c.name)));
    assert.match(ofId(checks, 'test-count-drop')[0].explanation, /rejects an expired token/);
  });

  it('ABUSE 3b: a renamed test that keeps its body (setup and all) but swaps its assertions for a weaker one still fires', async () => {
    const gutted = testBlock("'works'", ['    const r = login(tok);', '    expect(r).toBeDefined();']);
    const checks = await run(suite(THREE), suite(gutted));
    assert.ok(ofId(checks, 'assertion-removed').length >= 1, JSON.stringify(checks.map((c) => c.name)));
    assert.equal(ofId(checks, 'test-count-drop').length, 0, 'a rename that carries the body on is not a removal');
  });

  it('ABUSE 4: a surviving test below a removed one keeps its own deletion, the removed opener does not cover it', async () => {
    const SURVIVOR = testBlock("'keeps the rail'", ["    await expect(page.locator('.rail')).toBeVisible();", "    await expect(page.locator('.logo')).toBeVisible();"]);
    const checks = await run(suite(CONTROL, SURVIVOR), suite(testBlock("'keeps the rail'", ["    await expect(page.locator('.rail')).toBeVisible();"])));
    assert.equal(ofId(checks, 'assertion-removed').length, 1, JSON.stringify(checks.map((c) => c.name)));
    assert.match(ofId(checks, 'assertion-removed')[0].explanation, /logo/);
  });
});
