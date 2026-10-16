'use strict';
/**
 * The one definition of the listing's per-row `running` answer: is the
 * STORED value the one the running process holds? Pure data, no imports, so
 * the server listing (./panel.js runningStateOf) and the client panel
 * (admin/secrets/running-logic.js) both require THIS list instead of each
 * spelling its own (doctrine §4). api.ts mirrors it as a TS union, and
 * tests/admin-secrets-panel.test.js pins that the two agree.
 */
const RUNNING_STATES = Object.freeze(['live', 'pending_restart', 'shadowed', 'not_stored']);

module.exports = { RUNNING_STATES };
