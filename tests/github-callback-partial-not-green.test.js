// =============================================================================
// KI 169 (Doctrine 6): a pass from a fallback never wears the green tick.
// toCommitState must not return "success" for a scan that did not fully run.
//   fallback, 0 issues  -> error      | CONTROL full engine, clean   -> success
//   budget cut, 0 issues -> error     | CONTROL fallback + blocking  -> failure
//   crash only           -> error     |
// =============================================================================
const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const lib = (f) => path.resolve(__dirname, '..', 'website', 'app', 'lib', f);
const { toCommitState, buildDescription } = require(lib('github-callback.js'));
const { incompleteRun, computeGateVerdict } = require(lib('gate-verdict.js'));

const mod = (name, over = {}) => ({ name, status: 'passed', checks: 1, issues: 0, duration: 1, details: [], ...over });
const summary = { total: 0, blocking: 0, softErrors: 0, warnings: 0, info: 0, duplicatesCollapsed: 0, hiddenLowConfidence: 0 };
const base = (over = {}) => ({
  status: 'complete', totalIssues: 0, duration: 100, engine: 'cli',
  modules: [mod('a'), mod('b')], findings: [], findingSummary: summary,
  engineMeta: { gateStatus: 'PASSED', deferred: [], budget: null }, ...over,
});
const blocking = { module: 'secrets', rule: 'aws-key', severity: 'error', blocking: true, confidence: 'high', file: 'a.js', line: 1, message: 'key' };

describe('KI 169: a partial scan never posts the green commit status', () => {
  it('engine fallback, 0 issues -> error', () => {
    const r = base({ engine: 'in-memory' });
    assert.strictEqual(computeGateVerdict(r, 'strict').state, 'success', 'precondition: the verdict alone says success');
    assert.strictEqual(toCommitState(r, 'strict'), 'error');
    assert.strictEqual(toCommitState(r, 'advisory'), 'error');
    assert.match(buildDescription(r, 'strict'), /^Partial/, 'the words stay');
  });

  it('budget cut, 0 issues -> error', () => {
    const r = base({ engineMeta: { gateStatus: 'PARTIAL', deferred: [], budget: { seconds: 240, intended: 4, ran: 2, deferredCount: 2, deferred: [] } } });
    assert.strictEqual(toCommitState(r, 'strict'), 'error');
    assert.match(buildDescription(r, 'strict'), /^Partial/);
  });

  it('crash only -> error', () => {
    const r = base({ modules: [mod('a', { status: 'skipped', checks: 0, crashed: 'Error: boom' }), mod('b')] });
    assert.strictEqual(toCommitState(r, 'strict'), 'error');
    assert.strictEqual(toCommitState(r, 'advisory'), 'error');
  });

  it('CONTROL: full engine, clean -> success', () => {
    assert.strictEqual(toCommitState(base(), 'strict'), 'success');
    assert.strictEqual(toCommitState(base(), 'advisory'), 'success');
    assert.strictEqual(incompleteRun(base(), computeGateVerdict(base(), 'strict')), null);
  });

  it('CONTROL: fallback with a blocking finding stays failure', () => {
    const r = base({ engine: 'in-memory', totalIssues: 1, findings: [blocking], findingSummary: { ...summary, total: 1, blocking: 1 } });
    assert.strictEqual(toCommitState(r, 'strict'), 'failure');
  });

  it('incompleteRun names the kind and carries the sentence', () => {
    const fb = base({ engine: 'in-memory' });
    assert.strictEqual(incompleteRun(fb).kind, 'fallback');
    assert.match(incompleteRun(fb).sentence, /not a pass/);
  });
});
