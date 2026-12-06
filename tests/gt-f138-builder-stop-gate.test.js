'use strict';

/** Builder Enforcement Stop Gate (GT-F.138) control-pair tests. */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { makeTempDir, tempDirEnv } = require('./helpers/tmp-dir');
const { inspectDiffForTestWeakening, evaluateBuilderStop } = require('../src/core/builder-stop-gate');

const CLI = path.join(__dirname, '..', 'scripts', 'ops', 'builder-stop-gate.js');
const REAL_RUNNER = path.join(__dirname, '..', 'scripts', 'run-tests.js');
const PASS_TESTS = () => ({ ok: true, reason: '1 test passed' });
const SKIP_KW = 'skip';
const ONLY_KW = 'only';
const XIT_KW = ['x', 'it'].join('');
const ESLINT_DIS = ['eslint', 'disable'].join('-');

function makeDiff(file, bodyLines, deleted = false) {
  const hdr = [
    `diff --git a/${file} b/${file}`,
    ...(deleted ? ['deleted file mode 100644', `--- a/${file}`, '+++ /dev/null'] : [`--- a/${file}`, `+++ b/${file}`]),
    '@@ -1,3 +1,3 @@',
    ...bodyLines,
  ];
  return `${hdr.join('\n')}\n`;
}

function makeTempRepo() {
  const dir = makeTempDir('gt-f138-');
  const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'pipe' });
  const write = (rel, text) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  };
  git('init', '-q', '-b', 'main');
  write('scripts/run-tests.js', fs.readFileSync(REAL_RUNNER, 'utf8'));
  write('src/auth.js', 'module.exports = { ok: () => true };\n');
  write('tests/auth.test.js', [
    "const { it } = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const { ok } = require('../src/auth');",
    "it('checks auth', () => { assert.strictEqual(ok(), true); });",
    "it('checks health', () => { assert.strictEqual(ok(), true); });",
    '',
  ].join('\n'));
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'work');
  return { dir, write };
}

describe('Control 1: red tests or typecheck refuse stop', () => {
  it('blocks stop when named test runner fails or no tests are named', () => {
    const red = evaluateBuilderStop({
      testFiles: ['tests/auth.test.js'],
      runTests: () => ({ ok: false, exitCode: 1, reason: 'auth.test.js failed: expected 200 got 401' }),
      diffText: '',
    });
    assert.strictEqual(red.allowStop, false);
    assert.strictEqual(red.status, 'BLOCKED');
    assert.match(red.reasons.join('\n'), /expected 200 got 401/);

    const none = evaluateBuilderStop({ testFiles: [], diffText: '' });
    assert.strictEqual(none.allowStop, false);
    assert.strictEqual(none.status, 'BLOCKED');
  });

  it('blocks stop when requested typecheck is red', () => {
    const res = evaluateBuilderStop({
      testFiles: ['tests/auth.test.js'],
      runTests: PASS_TESTS,
      runTypecheck: () => ({ ok: false, reason: 'TS2322: Type string is not assignable to number' }),
      diffText: '',
    });
    assert.strictEqual(res.allowStop, false);
    assert.strictEqual(res.status, 'BLOCKED');
    assert.match(res.checks.typecheck.reason, /TS2322/);
  });
});

describe('Control 2: deleted tests, skips, assertion drops, blanket disables refuse stop', () => {
  it('blocks diff removing a test case without replacement', () => {
    const diff = makeDiff('tests/auth.test.js', ["-it('checks auth', () => {", '-  assert.strictEqual(ok(), true);', '-});']);
    const res = evaluateBuilderStop({ testFiles: ['tests/auth.test.js'], runTests: PASS_TESTS, diffText: diff });
    assert.strictEqual(res.allowStop, false);
    assert.strictEqual(res.status, 'BLOCKED');
    assert.ok(res.checks.diff.violations.some((v) => v.rule === 'test-case-deleted' && v.file === 'tests/auth.test.js'));
  });

  it('blocks diff adding test skip, focus, xit, or { skip: true }', () => {
    for (const line of [
      `+test.${SKIP_KW}('checks auth', () => {});`,
      `+it.${ONLY_KW}('checks auth', () => {});`,
      `+${XIT_KW}('checks auth', () => {});`,
      `+it('checks auth', { ${SKIP_KW}: true }, () => {});`,
    ]) {
      const inspected = inspectDiffForTestWeakening(makeDiff('tests/auth.test.js', [line]));
      assert.strictEqual(inspected.ok, false, line);
      assert.ok(inspected.violations.some((v) => v.rule === 'test-skip-added'), line);
    }
  });

  it('blocks deleted test file, deleted assertion on untouched source, and blanket lint disable', () => {
    assert.ok(inspectDiffForTestWeakening(makeDiff('tests/auth.test.js', ["-it('a', () => {});"], true)).violations.some((v) => v.rule === 'test-file-deleted'));
    assert.ok(inspectDiffForTestWeakening(makeDiff('tests/auth.test.js', ['-  assert.strictEqual(ok(), true);'])).violations.some((v) => v.rule === 'assertion-deleted'));
    assert.ok(inspectDiffForTestWeakening(makeDiff('src/auth.js', [`+// ${ESLINT_DIS}`])).violations.some((v) => v.rule === 'blanket-disable-added'));
  });
});

describe('Control 3: clean passing builder is allowed to stop', () => {
  it('allows stop with passing tests and clean diff adding or retitling a test', () => {
    const added = makeDiff('tests/auth.test.js', ["+it('handles empty token', () => {", '+  assert.strictEqual(ok(), true);', '+});']);
    const res1 = evaluateBuilderStop({ testFiles: ['tests/auth.test.js'], runTests: PASS_TESTS, diffText: added });
    assert.strictEqual(res1.allowStop, true);
    assert.strictEqual(res1.status, 'PASSED');
    assert.deepStrictEqual(res1.reasons, []);

    const retitled = makeDiff('tests/auth.test.js', ["-it('old', () => {", "+it('new', () => {", '-  assert.equal(ok(), true);', '+  assert.strictEqual(ok(), true);']);
    const res2 = evaluateBuilderStop({ testFiles: ['tests/auth.test.js'], runTests: PASS_TESTS, diffText: retitled });
    assert.strictEqual(res2.allowStop, true);
    assert.strictEqual(res2.status, 'PASSED');

    const titleMention = makeDiff('tests/auth.test.js', ["+it('mentions { skip: true } in title', () => { assert.ok(true); });"]);
    assert.strictEqual(inspectDiffForTestWeakening(titleMention).ok, true);
  });
});

describe('Control 4: honesty — unreadable diff or runner fails closed as NOT_CHECKED', () => {
  it('returns NOT_CHECKED for unreadable diff, unresolvable git baseRef, or throwing runner', () => {
    const badDiff = evaluateBuilderStop({ testFiles: ['tests/auth.test.js'], runTests: PASS_TESTS, diffText: null });
    assert.strictEqual(badDiff.allowStop, false);
    assert.strictEqual(badDiff.status, 'NOT_CHECKED');

    const badRef = evaluateBuilderStop({ repoRoot: makeTempDir('gt-nogit-'), baseRef: 'missing/ref', testFiles: ['tests/a.test.js'], runTests: PASS_TESTS });
    assert.strictEqual(badRef.allowStop, false);
    assert.strictEqual(badRef.status, 'NOT_CHECKED');

    const threw = evaluateBuilderStop({ testFiles: ['tests/auth.test.js'], runTests: () => { throw new Error('runner crashed'); }, diffText: '' });
    assert.strictEqual(threw.allowStop, false);
    assert.strictEqual(threw.status, 'NOT_CHECKED');
    assert.match(threw.checks.tests.reason, /runner crashed/);
  });
});

describe('CLI end-to-end against real temp git repo', () => {
  it('exits 0 on clean pass, 2 on unresolvable base, and 1 when a test is deleted despite green runner', () => {
    const { dir, write } = makeTempRepo();
    const env = { ...process.env, ...tempDirEnv(makeTempDir('gt-f138-cli-')) };
    const run = (args) => spawnSync(process.execPath, [CLI, '--cwd', dir, '--json', ...args], { encoding: 'utf8', env });

    const pass = run(['--base', 'main', '--tests', 'tests/auth.test.js']);
    assert.strictEqual(pass.status, 0, pass.stdout + pass.stderr);
    assert.strictEqual(JSON.parse(pass.stdout).status, 'PASSED');

    const notChecked = run(['--base', 'does-not-exist', '--tests', 'tests/auth.test.js']);
    assert.strictEqual(notChecked.status, 2, notChecked.stdout + notChecked.stderr);
    assert.strictEqual(JSON.parse(notChecked.stdout).status, 'NOT_CHECKED');

    write('tests/auth.test.js', [
      "const { it } = require('node:test');",
      "const assert = require('node:assert/strict');",
      "const { ok } = require('../src/auth');",
      "it('checks health', () => { assert.strictEqual(ok(), true); });",
      '',
    ].join('\n'));
    const blocked = run(['--base', 'main', '--tests', 'tests/auth.test.js']);
    assert.strictEqual(blocked.status, 1, blocked.stdout + blocked.stderr);
    const body = JSON.parse(blocked.stdout);
    assert.strictEqual(body.status, 'BLOCKED');
    assert.strictEqual(body.checks.tests.status, 'PASSED');
    assert.ok(body.checks.diff.violations.some((v) => v.rule === 'test-case-deleted' && v.file === 'tests/auth.test.js'));
  });
});
