'use strict';
/**
 * Re-export shim. The severity map (finding → blocking / held / warning /
 * info, with its glyph and word) lives in the engine at
 * src/core/severity-map.js, so the CLI, the hosted free suite and the PR
 * comment print ONE severity per finding (Doctrine §4; onboarding PR 12).
 * Same pattern as compliance-mappings.js.
 */
module.exports = require('../../../src/core/severity-map.js');
