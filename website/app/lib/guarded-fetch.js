/**
 * Re-export shim — the canonical guarded fetch lives at src/core/guarded-fetch.js
 * (the engine's live-scan fetchers need it too, and website/ is not in the npm
 * package). It is the ONE way a hosted scan fetches a URL a customer supplied:
 * every redirect hop re-runs the SSRF validator (src/core/ssrf-guard.js).
 *
 * Keep it a one-line re-export: tests/lib-shims.test.js asserts function IDENTITY
 * against the src/core canonical, so a forked copy (a second idea of which hops
 * are safe) fails the suite.
 */
module.exports = require('../../../src/core/guarded-fetch.js');
