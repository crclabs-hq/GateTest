'use strict';

/**
 * Which engine modules belong on a website scan — ONE definition (Doctrine #4).
 *
 * The `web` suite carries `memory` (Codebase Memory, a repository module that
 * records a project's history under .gatetest/). It has nothing to say about a
 * URL, yet it showed as a row in the live scan and counted toward "N of M
 * modules". The hosted routes drop it from events and from coverage here; the
 * suite list itself lives in src/core/config.js.
 */

const NOT_APPLICABLE_TO_URL_SCAN = Object.freeze(['memory']);

function isApplicableToUrlScan(moduleName) {
  return !NOT_APPLICABLE_TO_URL_SCAN.includes(moduleName);
}

/** Module results with the non-applicable ones removed. */
function applicableResults(results) {
  return (Array.isArray(results) ? results : []).filter((r) => r && isApplicableToUrlScan(r.module || r.name));
}

module.exports = { NOT_APPLICABLE_TO_URL_SCAN, isApplicableToUrlScan, applicableResults };
