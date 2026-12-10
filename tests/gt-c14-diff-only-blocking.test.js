'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { resolvePrDiffScope, evaluateDiffOnlyGate, partitionDiffOnlyFindings } = require('../src/core/pr-diff-scope');

const legacy = Array.from({ length: 12 }, (_, i) => ({ file: `src/old${i}.js`, line: 3, severity: 'error', module: 'x' }));
const scoped = (files, lines) => resolvePrDiffScope({ compareApiFiles: files.map((f) => ({ filename: f, addedLines: lines })), headSha: 'a', baseSha: 'b' });

test('clean diff with many legacy findings: PASSED, backlog reported', () => {
  const scope = scoped(['src/new.js'], [1, 2]);
  assert.strictEqual(scope.status, 'scoped');
  const r = evaluateDiffOnlyGate(legacy, scope, { env: {} });
  assert.strictEqual(r.gate, 'PASSED');
  assert.strictEqual(r.legacyBacklogCount, 12);
  assert.strictEqual(r.legacyBacklog.length, 12);
});

test('diff introducing one finding blocks on exactly that one (control pair)', () => {
  const scope = scoped(['src/new.js'], [1, 2]);
  const intro = { file: 'src/new.js', line: 2, severity: 'error' };
  const r = evaluateDiffOnlyGate([...legacy, intro], scope, { env: {} });
  assert.strictEqual(r.gate, 'BLOCKED');
  assert.deepStrictEqual(r.blocking, [intro]);
  assert.strictEqual(r.legacyBacklogCount, 12);
});

test('pre-existing finding on an untouched line of a changed file is legacy', () => {
  const scope = scoped(['src/new.js'], [10]);
  const r = evaluateDiffOnlyGate([{ file: 'src/new.js', line: 2, severity: 'error' }], scope, { env: {} });
  assert.strictEqual(r.gate, 'PASSED');
  assert.strictEqual(r.legacyBacklogCount, 1);
});

test('unresolved base: not_checked note and full blocking', () => {
  const scope = resolvePrDiffScope({});
  assert.notStrictEqual(scope.status, 'scoped');
  const r = evaluateDiffOnlyGate(legacy, scope, { env: {} });
  assert.strictEqual(r.scopeStatus, 'not_checked');
  assert.match(r.note, /NOT CHECKED/);
  assert.strictEqual(r.gate, 'BLOCKED');
  assert.strictEqual(r.legacyBacklogCount, 0);
});

test('explicit opt-out blocks on everything', () => {
  const scope = scoped(['src/new.js'], [1]);
  for (const opts of [{ blockOnAll: true }, { env: { GATETEST_BLOCK_ON_ALL: '1' } }]) {
    const r = partitionDiffOnlyFindings(legacy, scope, opts);
    assert.strictEqual(r.mode, 'block-all');
    assert.strictEqual(r.blocking.length, 12);
  }
});
