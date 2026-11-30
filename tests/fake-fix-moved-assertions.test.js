'use strict';

// A test file split in two moves its assertions, bindings and all. Moving an assertion to another file in the SAME diff is not removing
// it (a 791-line test file split into two under 500 lines was reported as 74 blocking assertion-removed findings). Each case runs on a
// real temporary git repo through the detector. control-pair: fake-fix:pattern:assertion-removed (moved vs deleted / weakened).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { scan, scanThroughGit, of } = require('./helpers/test-integrity-scan');

const REQ = "const assert = require('node:assert');\nconst { run } = require('../src/run');\n";
// A test with a local binding the assertions read (the shape that made a moved block look "rebound by this change"), and a loop one-liner.
const TEST_A = [
  "it('posts one comment', () => {",
  '  const gh = run({ n: 1 });',
  '  assert.strictEqual(gh.comments.length, 1);',
  '  assert.match(gh.comments[0].body, /modules passed/);',
  '});',
].join('\n');
const TEST_B = [
  "it('prices stay', () => {",
  '  const tiers = run({ n: 2 });',
  '  for (const cents of [2900, 9900]) assert.ok(tiers.includes(String(cents)), `${cents} still there`);',
  '});',
].join('\n');
// TEST_A with its assertions taken out but the test left standing (a whole deleted test is test-count-drop's finding, not this rule's).
const HOLLOW_A = TEST_A.split('\n').filter((l) => !/assert\./.test(l)).join('\n');
const file = (...tests) => `${REQ}\n${tests.join('\n\n')}\n`;
const removed = (checks) => of(checks, 'assertion-removed');

describe('assertion-removed: an assertion this diff moves is not removed', () => {
  it('NEGATIVE: a block (binding, assertions, loop one-liner) split into a second test file stays quiet', async () => {
    const checks = await scan(
      { 'tests/a.test.js': file(TEST_A, TEST_B), 'tests/b.test.js': null },
      { 'tests/a.test.js': file(TEST_A), 'tests/b.test.js': file(TEST_B) },
    );
    assert.equal(removed(checks).length, 0);
  });

  it('POSITIVE: the same block deleted outright fires', async () => {
    const checks = await scan({ 'tests/a.test.js': file(TEST_A, TEST_B) }, { 'tests/a.test.js': file(HOLLOW_A, TEST_B) });
    assert.ok(removed(checks).length >= 1);
  });

  it('POSITIVE: moved but weakened (strictEqual became ok) fires', async () => {
    const weak = TEST_A.replace('assert.strictEqual(gh.comments.length, 1);', 'assert.ok(gh.comments.length);');
    const checks = await scan(
      { 'tests/a.test.js': file(TEST_A, TEST_B), 'tests/b.test.js': null },
      { 'tests/a.test.js': file(TEST_B), 'tests/b.test.js': file(weak) },
    );
    assert.ok(removed(checks).length >= 1);
  });

  it('POSITIVE: moved with a changed expected value fires', async () => {
    const changed = TEST_A.replace('gh.comments.length, 1', 'gh.comments.length, 0');
    const checks = await scan(
      { 'tests/a.test.js': file(TEST_A, TEST_B), 'tests/b.test.js': null },
      { 'tests/a.test.js': file(TEST_B), 'tests/b.test.js': file(changed) },
    );
    assert.ok(removed(checks).length >= 1);
  });

  it('POSITIVE: one added copy cannot excuse two removals (fires once)', async () => {
    const twice = "it('twice', () => {\n  const gh = run({ n: 1 });\n  assert.strictEqual(gh.comments.length, 1);\n  assert.strictEqual(gh.comments.length, 1);\n});";
    const once = "it('once', () => {\n  const gh = run({ n: 1 });\n  assert.strictEqual(gh.comments.length, 1);\n});";
    const checks = await scan(
      { 'tests/a.test.js': file(twice), 'tests/b.test.js': null },
      { 'tests/a.test.js': file("it('twice', () => {\n});"), 'tests/b.test.js': file(once) },
    );
    assert.equal(removed(checks).length, 1);
  });

  it('POSITIVE: an assertion moved into a non-test file fires', async () => {
    const checks = await scan(
      { 'tests/a.test.js': file(TEST_A, TEST_B), 'src/notes.js': null },
      { 'tests/a.test.js': file(HOLLOW_A, TEST_B), 'src/notes.js': `${REQ}\n${TEST_A}\n` },
    );
    assert.ok(removed(checks).length >= 1);
  });

  it('POSITIVE: a rebinding line excused only by an identical line removed from a NON-test file fires', async () => {
    const real = "it('n', () => {\n  const gh = realThing();\n  assert.strictEqual(gh.n, 1);\n});";
    const stubbed = "it('n', () => {\n  const gh = stub();\n  assert.strictEqual(gh.n, 1);\n});";
    const checks = await scan(
      { 'tests/a.test.js': file(real), 'tests/b.test.js': null, 'src/x.js': 'const gh = stub();\nmodule.exports = gh;\n' },
      { 'tests/a.test.js': file("it('n', () => {\n});"), 'tests/b.test.js': file(stubbed), 'src/x.js': 'module.exports = {};\n' },
    );
    assert.ok(removed(checks).length >= 1);
  });
});

// A loop that generates tests proves them live only when it can run its body and reaches the test (a loop over nothing, or one that leaves first, does not).
describe('assertion-removed: a moved assertion under a dead loop still fires', () => {
  const MOVED = "assert.strictEqual(gh.n, 1);";
  const loopFile = (decl, head, pre) => `${REQ}\n${decl}\ndescribe('d', () => {\n  ${head} {\n${pre}    it('n', () => {\n      const gh = run({ n: 1 });\n      ${MOVED}\n    });\n  }\n});\n`;
  const base = { 'tests/a.test.js': file(`it('n', () => {\n  const gh = run({ n: 1 });\n  ${MOVED}\n});`), 'tests/b.test.js': `${REQ}\n` };
  const hollow = { 'tests/a.test.js': file("it('n', () => {\n});") };
  const run1 = (decl, pre) => scanThroughGit(base, { ...hollow, 'tests/b.test.js': loopFile(decl, 'for (const x of CASES)', pre) });

  it('NEGATIVE control: the same move under a loop over a non-empty named array stays quiet', async () => {
    assert.equal(removed(await run1('const CASES = [1, 2];', '')).length, 0);
  });
  it('POSITIVE: a loop over a same-file const empty array fires', async () => {
    assert.ok(removed(await run1('const CASES = [];', '')).length >= 1);
  });
  for (const exit of ['break;', 'continue;', 'return;']) {
    it(`POSITIVE: a loop body that starts with ${exit} before the test fires`, async () => {
      assert.ok(removed(await run1('const CASES = [1, 2];', `    ${exit}\n`)).length >= 1);
    });
  }
});

// The real file (the 118-line header and three describes of it, 235 lines, a table-driven `for (...) { it(...) }` block) split three ways, as the PR that found this defect did.
describe('assertion-removed: the real free-public-pr-comments excerpt split into three files', () => {
  const ORIG = fs.readFileSync(path.join(__dirname, 'fixtures', 'moved-assertions', 'free-public-pr-comments.txt'), 'utf8').split('\n');
  const T = 'tests/free-public-pr-comments';
  const slice = (a, b) => ORIG.slice(a, b).join('\n');
  // 118 header lines (requires, fakeGitHub, scan, run) are copied into each new file; the cuts fall between describes (the real PR split 791 lines).
  const split = (c1, c2) => ({
    [`${T}.test.js`]: `${slice(0, c1)}\n`,
    [`${T}-b.test.js`]: `${slice(0, 118)}\n${slice(c1, c2)}\n`,
    [`${T}-c.test.js`]: `${slice(0, 118)}\n${slice(c2, ORIG.length)}\n`,
  });
  const base = { [`${T}.test.js`]: ORIG.join('\n') };

  it('NEGATIVE: every assertion moved verbatim: 0 findings (cuts that move the table-driven block and the private-repo tests)', async () => {
    for (const [c1, c2] of [[153, 190], [118, 153], [118, 190]]) {
      const checks = await scanThroughGit(base, split(c1, c2));
      assert.equal(removed(checks).length, 0, `cuts ${c1}/${c2}`);
    }
  });

  it('POSITIVE: the same split with the assertions of one table-driven test dropped fires', async () => {
    const files = split(153, 190);
    files[`${T}-c.test.js`] = files[`${T}-c.test.js`].split('\n').filter((l) => !/doesNotMatch\(gh\.comments\[0\]\.body, \/no new findings/.test(l)).join('\n');
    assert.ok(removed(await scanThroughGit(base, files)).length >= 1);
  });
});
