'use strict';

/**
 * Paid audit packs: the ONE home of which `packs/<id>` audit packs need a
 * licence key (ADR-035 stage 4, GT-F.npm-packs; the pattern is ADR-011's).
 *
 * A pack id maps to its entitlement string, always `pack:<id>`. The registry is
 * DERIVED from `PACK_IDS`, the engine-side copy of the pack SKUs the canonical
 * product catalog sells (`website/app/lib/product-catalog.ts` `PACK_SUITE_OF`; the
 * engine ships without `website/`, so it cannot import it). `tests/gt-s28-paid-packs-catalog.test.js`
 * fails if the two ever differ. Prices and sale modes stay in the catalog
 * (Boss Rule 1); this file only says which packs need an entitlement. A pack
 * that is not listed is free and behaves exactly as before.
 *
 * A paid pack run without its entitlement is NOT CHECKED (exit 2), never a
 * pass and never an error (Doctrine 1). The engine is open JavaScript, so the
 * local gate is a product boundary, not a cryptographic one; the website
 * issues the keys (`authenticateLicenseKey`, account_entitlements GT-C.6) and
 * the payment gates them.
 */

const { siteUrl } = require('./site-url');

/** Every pack id the catalog sells (one per `packs/<id>`). Add a sold pack here and in the catalog. */
const PACK_IDS = Object.freeze([
  'ai-app-rescue', 'cloud-iac-supply-chain', 'compliance-posture', 'enterprise-supply-chain-posture',
  'mergers-dataroom', 'polyglot-appsec', 'sovereign-ai-risk-dossier', 'sovereign-oci-agent-zero-trust',
  'sovereign-release-attestation', 'tech-dd-license', 'wordpress-agency', 'wordpress-plugin-cert',
]);

const ENTITLEMENT_PREFIX = 'pack:';

/** pack id -> entitlement, derived from PACK_IDS. */
const PAID_PACKS = Object.freeze(Object.fromEntries(PACK_IDS.map((id) => [id, `${ENTITLEMENT_PREFIX}${id}`])));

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
  PACK_IDS,
  PAID_PACKS,
  ENTITLEMENT_PREFIX,
  entitlementForPackId,
  isPaidPack,
  packEntitlement,
  allPackEntitlements,
  packNotCheckedLine,
};
