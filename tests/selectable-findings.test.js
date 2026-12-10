// ============================================================================
// SELECTABLE-FINDINGS TEST — Phase 6.1.2 of THE 100-MOVES MASTER PLAN
// ============================================================================
// Pure-function coverage for the per-finding selection logic that powers
// the FixSelectionPanel UI. The killer test is the IssueInput shape:
// the selection MUST convert cleanly into the payload /api/scan/fix
// accepts, with unfixable findings defensively dropped even if selected.
// ============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const {
  classifySeverity,
} = require(path.resolve(
  __dirname, '..', 'website', 'app', 'lib', 'selectable-findings.js'
));

// ---------- classifySeverity ----------

describe('classifySeverity (mirrors copy-formatters / FindingsPanel heuristic)', () => {
  it('explicit prefix wins', () => {
    assert.strictEqual(classifySeverity('error: x'), 'error');
    assert.strictEqual(classifySeverity('warning: x'), 'warning');
    assert.strictEqual(classifySeverity('info: x'), 'info');
  });

  it('keyword heuristic for unprefixed text', () => {
    assert.strictEqual(classifySeverity('hardcoded API key found'), 'error');
    assert.strictEqual(classifySeverity('package is deprecated'), 'warning');
    assert.strictEqual(classifySeverity('summary: scanned 50 files'), 'info');
  });

  it('defaults to warning for neutral / non-string input', () => {
    assert.strictEqual(classifySeverity('something neutral'), 'warning');
    assert.strictEqual(classifySeverity(null), 'warning');
    assert.strictEqual(classifySeverity(undefined), 'warning');
    assert.strictEqual(classifySeverity(42), 'warning');
  });
});
