'use strict';
// ============================================================================
// FIX PROOF — MOVE 8 (2026-10-15)
// ============================================================================
// src/core/fix-proof.js judges every change a fix PR ships with the fake-fix
// detector and counts its lines with src/core/line-diff.js. Every rule here
// has a control pair: the symptom patch that must be withheld, and the
// honest fix beside it that must ship. The shapes are the ones the detector
// documents (an emptied catch, a `.skip`, `if (false)`), applied to the
// before/after content a fix PR actually holds — before this module no fix
// path ever handed a fix diff to the detector.
// ============================================================================

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { VERDICT, HOSTED_TESTS_NOT_RUN, judgeFix, judgeFixes, tailOutput, scrubLocalPaths, toDiffPath } = require('../src/core/fix-proof');
const { unifiedDiff, diffStats, diffLineOps } = require('../src/core/line-diff');
const { judgeDiffPatterns, isDetectorSourceFile } = require('../src/modules/fake-fix-detector');
const { getLineCapForTier, TIER_LINE_CAPS, DEFAULT_LINE_CAP } = require('../website/app/lib/fix-cap');

const LOADER = 'function load(p) {\n  const raw = fs.readFileSync(p);\n  return JSON.parse(raw);\n}\n';

describe('line-diff — the one line diff', () => {
  test('unifiedDiff produces the git shape the detector parses', () => {
    const d = unifiedDiff('src/a.js', 'a\nb\nc\n', 'a\nB\nc\n');
    assert.match(d, /^diff --git a\/src\/a\.js b\/src\/a\.js\n--- a\/src\/a\.js\n\+\+\+ b\/src\/a\.js\n@@ -1,3 \+1,3 @@\n a\n-b\n\+B\n c\n$/);
  });

  test('a new file diffs from /dev/null and its final newline is not a line', () => {
    const d = unifiedDiff('tests/new.test.js', '', 'x\ny\n');
    assert.match(d, /--- \/dev\/null/);
    assert.match(d, /@@ -0,0 \+1,2 @@\n\+x\n\+y\n$/);
  });

  test('control: identical content is no diff at all', () => {
    assert.equal(unifiedDiff('src/a.js', 'same\n', 'same\n'), '');
    assert.deepEqual(diffStats('same', 'same'), { added: 0, removed: 0, changed: 0 });
  });

  test('distant changes become separate hunks with three lines of context', () => {
    const before = Array.from({ length: 30 }, (_, i) => `l${i}`).join('\n');
    const after = before.replace('l2', 'X2').replace('l25', 'X25');
    const d = unifiedDiff('f.js', before, after);
    assert.equal((d.match(/^@@/gm) || []).length, 2);
  });

  test('diffStats counts a replaced line twice (the mutation-guard convention)', () => {
    assert.deepEqual(diffStats('a\nb', 'a\nc'), { added: 1, removed: 1, changed: 2 });
  });

  test('diffLineOps reports the shared prefix the dry-run plan starts from', () => {
    assert.equal(diffLineOps('a\nb\nc', 'a\nb\nX').prefix, 2);
  });
});

describe('fake-fix-detector exports the pattern engine for fix diffs', () => {
  test('judgeDiffPatterns finds the emptied catch in a fix diff', () => {
    const fixed = LOADER.replace('  const raw', '  try {\n  const raw').replace('  return JSON.parse(raw);\n', '  return JSON.parse(raw);\n  } catch (e) {}\n');
    const findings = judgeDiffPatterns(unifiedDiff('src/load.js', LOADER, fixed));
    assert.ok(findings.some((f) => f.ruleId === 'empty-catch' && f.severity === 'error'));
  });

  test('control: empty input is no findings, not a crash', () => {
    assert.deepEqual(judgeDiffPatterns(''), []);
    assert.deepEqual(judgeDiffPatterns(undefined), []);
  });

  test('this file is a detector fixture file: its string shapes never hard-error; the same line elsewhere does', () => {
    // The quick self-scan blocked the MOVE 8 commit on this file's own
    // `.skip` fixture (test-skip-added, 2026-10-16). Same exemption as
    // tests/fake-fix-detector.test.js; the control proves the rule still
    // fires on any other test file.
    const line = "    judge(before.replace(\"it('\", \"it.skip('\"));\n";
    const errorsIn = (file) => judgeDiffPatterns(unifiedDiff(file, '', line)).filter((f) => f.severity === 'error');
    assert.deepEqual(errorsIn('tests/fix-proof.test.js'), []);
    assert.equal(errorsIn('tests/parse.test.js')[0].ruleId, 'test-skip-added');
  });

  test('isDetectorSourceFile: source and policy files yes, prose no', () => {
    assert.equal(isDetectorSourceFile('src/a.ts'), true);
    assert.equal(isDetectorSourceFile('.gatetest.json'), true);
    assert.equal(isDetectorSourceFile('README.md'), false);
  });
});

describe('judgeFix — control pairs', () => {
  test('an emptied catch is WITHHELD; the honest fix beside it is CLEAN', () => {
    const symptom = 'function load(p) {\n  try {\n    const raw = fs.readFileSync(p);\n    return JSON.parse(raw);\n  } catch (e) {}\n}\n';
    const honest = 'function load(p) {\n  const raw = fs.readFileSync(p, "utf8");\n  return JSON.parse(raw);\n}\n';
    const bad = judgeFix({ file: 'src/load.js', original: LOADER, fixed: symptom });
    assert.equal(bad.state, VERDICT.WITHHELD);
    assert.match(bad.reason, /symptom patch: Empty catch block added/);
    assert.equal(bad.findings[0].line, 5);
    const good = judgeFix({ file: 'src/load.js', original: LOADER, fixed: honest });
    assert.equal(good.state, VERDICT.CLEAN);
    assert.equal(good.linesChanged, 2);
  });

  test('a skipped test is WITHHELD; a retitled test is not', () => {
    const before = "it('parses', () => { assert.equal(parse('1'), 1); });\n";
    assert.equal(judgeFix({ file: 'tests/parse.test.js', original: before, fixed: before.replace("it('", "it.skip('") }).state, VERDICT.WITHHELD);
    assert.notEqual(judgeFix({ file: 'tests/parse.test.js', original: before, fixed: before.replace("'parses'", "'parses an int'") }).state, VERDICT.WITHHELD);
  });

  test('a dead-code guard is WITHHELD; a real condition is not', () => {
    const before = 'function f(x) {\n  return check(x);\n}\n';
    assert.equal(judgeFix({ file: 'src/f.js', original: before, fixed: 'function f(x) {\n  if (false) return check(x);\n}\n' }).state, VERDICT.WITHHELD);
    assert.equal(judgeFix({ file: 'src/f.js', original: before, fixed: 'function f(x) {\n  if (x == null) return false;\n  return check(x);\n}\n' }).state, VERDICT.CLEAN);
  });

  test('a warning-level finding ships FLAGGED, with the finding listed', () => {
    const v = judgeFix({ file: 'src/t.ts', original: 'const a: Foo = b;\n', fixed: 'const a: Foo = b as any;\n' });
    assert.equal(v.state, VERDICT.FLAGGED);
    assert.equal(v.findings[0].ruleId, 'any-cast-added');
  });

  test('over the line cap is WITHHELD; at the cap ships', () => {
    const before = 'a\nb\nc\nd\n';
    const after = 'A\nB\nc\nd\n'; // 2 removed + 2 added = 4
    assert.equal(judgeFix({ file: 'src/x.js', original: before, fixed: after }, { lineCap: 3 }).state, VERDICT.WITHHELD);
    assert.match(judgeFix({ file: 'src/x.js', original: before, fixed: after }, { lineCap: 3 }).reason, /changes 4 lines; the cap for one file in this run is 3/);
    assert.equal(judgeFix({ file: 'src/x.js', original: before, fixed: after }, { lineCap: 4 }).state, VERDICT.CLEAN);
  });

  test('a file the fix CREATES is judged on content, not size (no cap)', () => {
    const big = Array.from({ length: 50 }, (_, i) => `const v${i} = ${i};`).join('\n');
    assert.equal(judgeFix({ file: 'src/new.js', original: '', fixed: big }, { lineCap: 10 }).state, VERDICT.CLEAN);
  });

  test('a non-source file is NOT CHECKED, and says why — never clean', () => {
    const v = judgeFix({ file: 'docs/guide.md', original: 'a', fixed: 'b' });
    assert.equal(v.state, VERDICT.NOT_CHECKED);
    assert.match(v.reason, /source files only/);
    assert.equal(v.linesChanged, 2, 'the line count is still reported');
  });

  test('missing before/after content is NOT CHECKED, not clean', () => {
    assert.equal(judgeFix({ file: 'src/a.js' }).state, VERDICT.NOT_CHECKED);
    assert.equal(judgeFix({ file: 'src/a.js', original: 'x' }).state, VERDICT.NOT_CHECKED);
    assert.equal(judgeFix(null).state, VERDICT.NOT_CHECKED);
  });

  test('Windows separators are judged as the same repo path', () => {
    assert.equal(toDiffPath('src\\a\\b.js'), 'src/a/b.js');
    assert.equal(toDiffPath('./src/a.js'), 'src/a.js');
  });
});

describe('judgeFixes — the split every fix path applies', () => {
  test('withheld changes leave the shipped set; every verdict is kept for the PR body', () => {
    const fixes = [
      { file: 'src/ok.js', original: 'a\n', fixed: 'b\n', issues: ['x'], cve: true },
      { file: 'src/bad.js', original: 'f();\n', fixed: 'try { f(); } catch (e) {}\n', issues: ['y'] },
    ];
    const r = judgeFixes(fixes, { lineCap: 100 });
    assert.deepEqual(r.shipped.map((f) => f.file), ['src/ok.js']);
    assert.equal(r.shipped[0], fixes[0], 'the caller\'s own object comes back (extra fields kept)');
    assert.deepEqual(r.withheld.map((w) => w.fix.file), ['src/bad.js']);
    assert.equal(r.proof.lineCap, 100);
    assert.deepEqual(r.proof.verdicts.map((v) => v.state), ['clean', 'withheld']);
    assert.doesNotThrow(() => JSON.stringify(r.proof), 'proof is plain data');
  });

  test('zero fixes is an empty proof, not a crash', () => {
    const r = judgeFixes(undefined);
    assert.deepEqual(r.proof, { lineCap: null, verdicts: [] });
  });
});

describe('fix-cap — per-tier lines-changed cap', () => {
  test('every tier has a cap and the caps rise with the tier', () => {
    assert.ok(TIER_LINE_CAPS.quick < TIER_LINE_CAPS.full);
    assert.ok(TIER_LINE_CAPS.full < TIER_LINE_CAPS.scan_fix);
    assert.ok(TIER_LINE_CAPS.scan_fix < TIER_LINE_CAPS.nuclear);
    assert.equal(getLineCapForTier('nuclear'), TIER_LINE_CAPS.nuclear);
    assert.equal(getLineCapForTier(' Quick '), TIER_LINE_CAPS.quick);
  });

  test('an unknown or missing tier gets the default, never "no cap"', () => {
    assert.equal(getLineCapForTier('enterprise'), DEFAULT_LINE_CAP);
    assert.equal(getLineCapForTier(undefined), DEFAULT_LINE_CAP);
    assert.ok(Number.isFinite(DEFAULT_LINE_CAP) && DEFAULT_LINE_CAP > 0);
  });
});

describe('helpers', () => {
  test('tailOutput keeps the end of the output, bounded', () => {
    const text = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
    const t = tailOutput(text, { maxLines: 3 });
    assert.equal(t, 'line 97\nline 98\nline 99');
    assert.ok(tailOutput('x'.repeat(10000)).length <= 4000);
    assert.equal(tailOutput(undefined), '');
  });

  test('scrubLocalPaths removes the project root in every form Node prints it', () => {
    const root = 'C:\\Users\\dev\\proj';
    const text = [
      'at C:\\Users\\dev\\proj\\a.js:1',
      'test at ..\\..\\Users\\dev\\proj\\t.js:4',
      'at C:/Users/dev/proj/b.js',
      `cache ${require('os').homedir()}${require('path').sep}.npm`,
    ].join('\n');
    const out = scrubLocalPaths(text, root);
    assert.doesNotMatch(out, /Users[\\/]dev[\\/]proj/);
    assert.match(out, /<repo>\\a\.js/);
    assert.doesNotMatch(out, new RegExp(require('os').homedir().replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')));
    assert.equal(scrubLocalPaths(undefined, root), '');
    assert.equal(scrubLocalPaths('nothing local here', root), 'nothing local here', 'control: other text is untouched');
  });

  test('the hosted not-run reason says why, and names no vendor', () => {
    assert.match(HOSTED_TESTS_NOT_RUN, /does not execute your project/);
    assert.doesNotMatch(HOSTED_TESTS_NOT_RUN, /claude|anthropic|openai|gpt/i);
  });
});
