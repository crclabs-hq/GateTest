'use strict';
/**
 * The GateTest CLI as OUR OWN scripts run it (ADR-011). The precision corpus,
 * the determinism check and the head-to-head scan third-party clones whose
 * `.gatetest.json` carries no first-party owner, so a licensed module (noSlop)
 * would report "not checked" in every run and its rules would never be
 * measured again (Doctrine 2). Each of those scripts spawns THIS file instead
 * of bin/gatetest.js; it takes the first-party grant in-process and then runs
 * the CLI unchanged. There is no flag, variable or config key behind it: the
 * only way to get the grant is to run this repository file.
 */

if (process.env.GATETEST_ENFORCE_STANDING === undefined) {
  process.env.GATETEST_ENFORCE_STANDING = '0';
}
require('../../src/core/licensed-modules').grantFirstParty();
require('../../bin/gatetest.js');
