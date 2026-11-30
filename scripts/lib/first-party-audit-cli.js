'use strict';
/**
 * `bin/gatetest-audit.js` as OUR OWN scripts run it (ADR-035 stage 4). Our
 * tooling runs every audit pack, paid ones included, through the first-party
 * grant (a process-local call, never a flag, variable or config key). Spawn this
 * file in place of the bare CLI; it takes the grant and runs the same entry.
 */

require('../../src/core/licensed-modules').grantFirstParty();
require('../../bin/gatetest-audit.js').main(process.argv.slice(2));
