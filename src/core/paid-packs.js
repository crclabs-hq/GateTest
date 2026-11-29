'use strict';

/**
 * Paid audit packs: the ONE home of which `packs/<id>` audit packs need a
 * licence key (ADR-035 stage 4, GT-F.npm-packs; the pattern is ADR-011's).
 *
 * A pack id maps to its entitlement string, always `pack:<id>`. The registry
 * starts EMPTY: Craig approves each pack's price (Boss Rule 3) and a pack is
 * added here, and to the price table on the website, in the same change. A pack
 * that is not listed is free and behaves exactly as before.
 *
 * A paid pack run without its entitlement is NOT CHECKED (exit 2), never a
 * pass and never an error (Doctrine 1). The engine is open JavaScript, so the
 * local gate is a product boundary, not a cryptographic one; the website
 * issues the keys (`authenticateLicenseKey`) and the payment gates them.
 */

const { siteUrl } = require('./site-url');

/** pack id -> entitlement. Add a paid pack here and nowhere else. */
const PAID_PACKS = Object.freeze({});

const ENTITLEMENT_PREFIX = 'pack:';

/** The entitlement string a pack id carries. Pure: it does not consult the registry. */
function entitlementForPackId(packId) {
  return `${ENTITLEMENT_PREFIX}${packId}`;
}

/** `registry` is a test seam; production callers use the default. */
function isPaidPack(packId, registry = PAID_PACKS) {
  return typeof packId === 'string' && Object.prototype.hasOwnProperty.call(registry, packId);
}

/** The entitlement a paid pack needs, or null for a free (or unknown) pack. */
function packEntitlement(packId, registry = PAID_PACKS) {
  return isPaidPack(packId, registry) ? registry[packId] : null;
}

/** Every paid pack's entitlement (the first-party grant covers all of them). */
function allPackEntitlements() {
  return Object.values(PAID_PACKS);
}

/**
 * The one plain line printed when a paid pack lacks its entitlement.
 * @param {string} packId
 * @param {string|null} [reason] why a supplied key did not count, when one was supplied
 */
function packNotCheckedLine(packId, reason) {
  const why = reason ? ` (${String(reason).replace(/^not checked: /, '')})` : '';
  return `NOT CHECKED: the ${packId} audit pack needs a GateTest licence key with the ${entitlementForPackId(packId)} entitlement${why}. Get one at ${siteUrl('/pricing')} and set GATETEST_API_KEY.`;
}

module.exports = {
  PAID_PACKS,
  ENTITLEMENT_PREFIX,
  entitlementForPackId,
  isPaidPack,
  packEntitlement,
  allPackEntitlements,
  packNotCheckedLine,
};
