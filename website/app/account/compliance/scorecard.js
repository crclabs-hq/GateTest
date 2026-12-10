'use strict';
// The one scorecard source for the panel: the engine's own builder (Doctrine 4).
// No project root and no scan summary are available to a page request, so every
// item is NOT CHECKED with its reason; a pass is never drawn from missing evidence.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { buildEuReadiness } = require('../../../../src/core/eu-readiness');

function loadScorecards() {
  return buildEuReadiness(null, {});
}

module.exports = { loadScorecards };
