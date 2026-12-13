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
const { verifyPackLicence } = require('./pack-licence');
const { PUBLIC_KEY_ENV_VAR, parseEntitlementPublicKeys } = require('./license-client');

const LICENCE_ENV_VAR = 'GATETEST_PACK_LICENCE';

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
 * Resolve purchased pack licence(s) from GATETEST_PACK_LICENCE (a single signed
 * DSSE statement or a JSON array of DSSE statements issued by pack-licence.js)
 * verified offline against GATETEST_ENTITLEMENT_PUBLIC_KEY (raw PEM, single-line
 * escaped-`\n` PEM, or JSON `{ keyId: pem }` rotation map).
 *
 * Absent grants nothing with `reason: null`. Explicitly supplied but invalid
 * (missing/bad key, malformed JSON, bad signature, wrong predicateType, tampered
 * subject, or unknown packId) grants nothing for the invalid entry and surfaces
 * a clear `reason` so callers can report why the licence was not honoured.
 *
 * @param {Record<string,string|undefined>} [env]
 * @returns {{ entitlements: Set<string>, reason: string|null }}
 */
function resolvePackLicence(env = process.env) {
  const raw = env && typeof env[LICENCE_ENV_VAR] === 'string' ? env[LICENCE_ENV_VAR].trim() : '';
  if (!raw) return { entitlements: new Set(), reason: null };

  const keyCfg = parseEntitlementPublicKeys(env && env[PUBLIC_KEY_ENV_VAR]);
  if (!keyCfg.ok) return { entitlements: new Set(), reason: `not checked: ${keyCfg.reason}` };
  const keys = keyCfg.keysById || keyCfg.single;
  if (!keys || (keys instanceof Map && keys.size === 0)) {
    return { entitlements: new Set(), reason: 'not checked: entitlement public key not configured' };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch { // error-ok — malformed licence JSON is reported as not checked, never a throw
    return { entitlements: new Set(), reason: 'not checked: pack licence is malformed JSON' };
  }

  const envelopes = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === 'object' ? [parsed] : null);
  if (!envelopes || envelopes.length === 0) {
    return { entitlements: new Set(), reason: 'not checked: pack licence must be a signed DSSE object or non-empty array' };
  }

  const entitlements = new Set();
  let firstError = null;
  for (const envelope of envelopes) {
    const verdict = verifyPackLicence(envelope, keys);
    if (!verdict.ok) {
      if (!firstError) firstError = `not checked: pack licence rejected (${verdict.reason})`;
      continue;
    }
    const id = verdict.predicate.packId;
    if (!isPaidPack(id)) {
      if (!firstError) firstError = 'not checked: pack licence names an unknown pack';
      continue;
    }
    entitlements.add(PAID_PACKS[id]);
  }
  return { entitlements, reason: firstError };
}

/**
 * Convenience view returning just the verified entitlement set from GATETEST_PACK_LICENCE.
 * @param {Record<string,string|undefined>} [env]
 * @returns {Set<string>}
 */
function licenceEntitlements(env = process.env) {
  return resolvePackLicence(env).entitlements;
}

/**
 * The one plain line printed when a paid pack lacks its entitlement.
 * @param {string} packId
 * @param {string|null} [reason] why a supplied key or licence did not count, when one was supplied
 */
function packNotCheckedLine(packId, reason) {
  const why = reason ? ` (${String(reason).replace(/^not checked: /, '')})` : '';
  return `NOT CHECKED: the ${packId} audit pack needs a GateTest licence key with the ${entitlementForPackId(packId)} entitlement${why}. Get one at ${siteUrl('/pricing')} and set GATETEST_API_KEY or ${LICENCE_ENV_VAR}.`;
}

module.exports = {
  PACK_IDS,
  PAID_PACKS,
  ENTITLEMENT_PREFIX,
  entitlementForPackId,
  isPaidPack,
  packEntitlement,
  allPackEntitlements,
  resolvePackLicence,
  licenceEntitlements,
  LICENCE_ENV_VAR,
  packNotCheckedLine,
};
