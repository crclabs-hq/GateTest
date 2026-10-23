'use strict';
/**
 * Re-export shim. The fix-proof verdicts (the fake-fix detector's judgement
 * of every change a fix PR ships, and the lines-changed count) live in the
 * engine at src/core/fix-proof.js so the hosted fix route, `gatetest
 * --auto-pr`, the AI CI-fixer and MCP compose_pr judge with ONE definition
 * (Doctrine §4). Same pattern as compliance-mappings.js.
 */
module.exports = require('../../../src/core/fix-proof.js');
