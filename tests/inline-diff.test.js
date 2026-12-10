// ============================================================================
// INLINE-DIFF TEST — Phase 6.1.3 of THE 100-MOVES MASTER PLAN
// ============================================================================
// Pure-function coverage for the diff helper that powers DiffViewer +
// PR-composer diff embedding. Critical correctness properties:
//   - identical input/output ⇒ no hunks (no spurious diffs)
//   - line additions/removals correctly attributed
//   - hunks are 1-indexed (matches `diff -u`)
//   - oversize files fall back gracefully without OOM
// ============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const {
  splitLines,
  diffLines,
} = require(path.resolve(
  __dirname, '..', 'website', 'app', 'lib', 'inline-diff.js'
));

// ---------- splitLines ----------

describe('splitLines', () => {
  it('returns empty array for non-string / empty input', () => {
    assert.deepStrictEqual(splitLines(null), []);
    assert.deepStrictEqual(splitLines(undefined), []);
    assert.deepStrictEqual(splitLines(42), []);
  });

  it('preserves single empty string as one empty line', () => {
    assert.deepStrictEqual(splitLines(''), ['']);
  });

  it('splits multi-line text without trailing empty line', () => {
    assert.deepStrictEqual(splitLines('a\nb\nc'), ['a', 'b', 'c']);
    assert.deepStrictEqual(splitLines('a\nb\nc\n'), ['a', 'b', 'c']);
  });

  it('preserves intermediate empty lines', () => {
    assert.deepStrictEqual(splitLines('a\n\nb'), ['a', '', 'b']);
  });
});

// ---------- diffLines ----------

describe('diffLines', () => {
  it('identical input → all eq', () => {
    const edits = diffLines(['a', 'b', 'c'], ['a', 'b', 'c']);
    assert.strictEqual(edits.every((e) => e.type === 'eq'), true);
    assert.strictEqual(edits.length, 3);
  });

  it('addition only', () => {
    const edits = diffLines(['a'], ['a', 'b']);
    assert.deepStrictEqual(edits.map((e) => e.type), ['eq', 'add']);
    assert.strictEqual(edits[1].text, 'b');
  });

  it('removal only', () => {
    const edits = diffLines(['a', 'b'], ['a']);
    assert.deepStrictEqual(edits.map((e) => e.type), ['eq', 'del']);
    assert.strictEqual(edits[1].text, 'b');
  });

  it('replacement (one line changed)', () => {
    const edits = diffLines(['a', 'b', 'c'], ['a', 'B', 'c']);
    const types = edits.map((e) => e.type);
    // Algorithm produces del+add OR add+del depending on tiebreak;
    // either way one of each shows up between the eqs.
    assert.strictEqual(types[0], 'eq');
    assert.strictEqual(types[types.length - 1], 'eq');
    assert.strictEqual(types.includes('del'), true);
    assert.strictEqual(types.includes('add'), true);
  });

  it('completely different input', () => {
    const edits = diffLines(['a', 'b'], ['x', 'y']);
    assert.strictEqual(edits.filter((e) => e.type === 'del').length, 2);
    assert.strictEqual(edits.filter((e) => e.type === 'add').length, 2);
  });
});

// ---------- editsToHunks ----------
