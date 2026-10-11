'use strict';
/**
 * Website-side access to the CLI invocation strings (npx prefix, baseline
 * wizard, CI line). Thin re-export, the same shim pattern as
 * github-app-permissions.js: the quickstart, /developers and /docs/baseline
 * print exactly the bytes the CLI recap and the baseline wizard print.
 */
module.exports = require('../../../src/core/cli-invocation.js');
