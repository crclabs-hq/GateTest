'use strict';
// The snapshot reader's per-file caps and lockfile-name registry, as pure constants.
// One definition: repo-snapshot / tar-stream-parse (node-only, spools to disk) and
// gate-verdict (imported by the client-side playground through free-suite) both read
// from here, so a browser bundle never reaches repo-snapshot -> snapshot-spool -> node:fs.
const {
  LOCKFILE_NAMES,
  isLockfilePath,
  DEFAULT_MAX_LOCKFILE_BYTES,
} = require('../../../src/core/lockfile-names.js');
const {
  DEFAULT_LOCKFILE_BUDGET_BYTES,
  createLockfileTextBudget,
} = require('../../../src/core/lockfile-text-budget.js');

const DEFAULT_MAX_FILE_BYTES = 1024 * 1024; // single-file cap (matches GitHub Contents API's 1 MB)

module.exports = {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_LOCKFILE_BYTES,
  DEFAULT_LOCKFILE_BUDGET_BYTES,
  LOCKFILE_NAMES,
  isLockfilePath,
  createLockfileTextBudget,
};
