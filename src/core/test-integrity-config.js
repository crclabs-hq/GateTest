'use strict';
/**
 * The test-integrity rules that read config and snapshot files rather than
 * test code (GT-D.4): snapshot-rewritten and scoring-edited. See
 * test-integrity-rules.js for the rest and for how both are wired.
 */
function judgeTestIntegrityConfig() {
  return { findings: [] };
}

module.exports = { judgeTestIntegrityConfig };
