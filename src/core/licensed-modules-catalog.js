'use strict';

/**
 * Browser-safe registry of licensed engine modules (ADR-011).
 *
 * Separated from `src/core/licensed-modules.js` (which loads Node-only
 * `license-client.js` -> `offline-entitlement-token.js` Ed25519 verification)
 * so `"use client"` bundles import the engine's one source of truth without
 * reaching Node `crypto`. Re-exported by `src/core/licensed-modules.js`.
 */

/** module id -> entitlement. Add a licensed module here and nowhere else. */
const LICENSED_MODULES = Object.freeze({ noSlop: 'no-slop' });

function isLicensed(moduleName) {
  return Object.prototype.hasOwnProperty.call(LICENSED_MODULES, moduleName);
}

function entitlementFor(moduleName) {
  return isLicensed(moduleName) ? LICENSED_MODULES[moduleName] : null;
}

module.exports = { LICENSED_MODULES, isLicensed, entitlementFor };
