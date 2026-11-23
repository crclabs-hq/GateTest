'use strict';
/**
 * Every hosted engine result says what ran (Doctrine 1/6): `engineMeta.budget`
 * is present with numeric ran / intended / deferredCount even with no time
 * budget (`seconds: null`). Presence is not a cut: a complete run stays a plain
 * pass, a real cut still reads as a cut.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { runFullEngine } = require('../website/app/lib/cli-engine-runner');
const { computeGateVerdict, partialSentence, budgetCutOf } = require('../website/app/lib/gate-verdict');
const { budgetVerdictSentence, cutStatusOf } = require('../src/core/gate-status');

const FIXTURE = [
  { path: 'README.md', content: '# project\n' },
  { path: 'src/index.js', content: 'module.exports = function add(a, b) { return a + b; };\n' },
];
const asScan = (out) => ({ status: 'complete', engine: 'cli', ...out });

describe('engineMeta.budget on every engine result', () => {
  it('control (a): no time budget gives {seconds:null, intended:N, ran:N, deferredCount:0} and a plain pass', async () => {
    const out = await runFullEngine({ suite: 'quick', fileContents: FIXTURE });
    const b = out.engineMeta.budget;
    assert.ok(b, 'budget is always present');
    assert.equal(b.seconds, null);
    assert.equal(typeof b.intended, 'number');
    assert.ok(b.intended >= 10);
    assert.equal(b.ran, b.intended);
    assert.equal(b.deferredCount, 0);
    assert.ok(Number.isInteger(b.deferredCount) && b.deferredCount >= 0, 'deferredCount is a non-negative number, never null');
    assert.deepEqual(b.deferred, [], 'no deferred names on a complete run');
    assert.ok(Number.isInteger(b.ran) && Number.isInteger(b.intended));
    const scan = asScan(out);
    assert.equal(cutStatusOf(out.engineMeta), null, 'presence is not a cut');
    assert.equal(budgetCutOf(scan), null);
    assert.equal(partialSentence(scan), null);
    assert.equal(budgetVerdictSentence(out.engineMeta), null);
    const v = computeGateVerdict(scan, 'strict');
    assert.equal(v.partial || null, null, 'not partial');
    assert.equal(v.cut || null, null);
    assert.equal(v.state, 'success');
  });

  it('control (b): an exhausted deadline is still a cut with its counts, never a pass', async () => {
    const out = await runFullEngine({ suite: 'quick', fileContents: FIXTURE, deadlineMs: Date.now() - 1 });
    const b = out.engineMeta.budget;
    assert.equal(typeof b.seconds, 'number');
    assert.equal(b.ran, 0);
    assert.ok(b.deferredCount >= 10);
    assert.equal(b.intended, b.deferredCount);
    const scan = asScan(out);
    assert.equal(cutStatusOf(out.engineMeta), 'NOT_CHECKED');
    assert.ok(budgetCutOf(scan));
    assert.match(partialSentence(scan), /not a pass/);
    assert.equal(computeGateVerdict(scan, 'strict').partial, 'NOT_CHECKED');
  });
});
