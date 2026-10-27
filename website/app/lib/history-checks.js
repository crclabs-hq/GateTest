'use strict';
/**
 * Website-side access to the engine's list of checks that read git history
 * (src/core/history-checks.js). Thin re-export, the same shim pattern as
 * cli-invocation.js: the quickstart names exactly the checks the CLI reports
 * as not checked on a one-commit repository or a depth-1 clone.
 */
module.exports = require('../../../src/core/history-checks.js');
