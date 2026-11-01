'use strict';

/**
 * `node --require` preload for a spawned `next start` in a test: sends the
 * Neon driver's HTTPS SQL requests to a plain-HTTP shim
 * (tests/helpers/neon-http-shim.js).
 *
 * GT_NEON_DRIVER_ORIGIN is the host the driver derives from DATABASE_URL
 * (`shim.driverOrigin`); GT_NEON_SHIM_ORIGIN is where the shim listens
 * (`shim.origin`). The driver calls the global `fetch` at call time, so
 * wrapping `fetch` here reaches the copy Next bundled into its server chunks
 * with no change to production code. Only a request to exactly the driver
 * origin is rewritten; everything else passes through.
 */

const from = process.env.GT_NEON_DRIVER_ORIGIN;
const to = process.env.GT_NEON_SHIM_ORIGIN;
if (from && to && typeof globalThis.fetch === 'function') {
  const real = globalThis.fetch.bind(globalThis);
  const prefix = `https://${from}/`;
  globalThis.fetch = function neonShimFetch(input, init) {
    const href = typeof input === 'string' ? input : (input && input.url) || String(input);
    if (href.startsWith(prefix)) return real(`http://${to}/${href.slice(prefix.length)}`, init);
    return real(input, init);
  };
}
