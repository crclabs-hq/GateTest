'use strict';

// A test file split in two moves its assertions, bindings and all. Moving an assertion to another file in the SAME diff is not removing
// it (a 791-line test file split into two under 500 lines was reported as 74 blocking assertion-removed findings). Each case runs on a
// real temporary git repo through the detector. control-pair: fake-fix:pattern:assertion-removed (moved vs deleted / weakened).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { scan, of } = require('./helpers/test-integrity-scan');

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
});
