'use strict';
// Pins standing OFF (GATETEST_ENFORCE_STANDING=0, every error blocks) for the test file that requires it, then
// hands back the same temp-dir helper tests/helpers/tmp-dir.js exports. The fixtures of those files plant a real
// blocking finding from a rule with no judged evidence yet; since the grace ended (2026-11-29) a hosted run
// reports such a rule as advisory, so they keep exercising the blocking path by pinning standing off here.
process.env.GATETEST_ENFORCE_STANDING = '0';

module.exports = require('./tmp-dir');
