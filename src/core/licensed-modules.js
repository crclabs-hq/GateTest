'use strict';

/**
 * Licensed modules (ADR-011): the ONE home of which modules need an
 * entitlement and where an entitlement can come from. A licensed module runs
 * only when the run holds its entitlement; otherwise it reports NOT CHECKED
 * (never a pass, never an error, exit code unaffected; Doctrine 1).
 *
 * The engine is open JavaScript, so local gating is a product boundary, not a
 * cryptographic one. The enforced boundary is hosted: a hosted run (options
 * `hosted: true`) takes ONLY the dispatcher's `licensedModules`, never the
 * environment key and never the owner key of a customer's own config.
 */

const licenseClient = require('./license-client');
const { siteUrl } = require('./site-url');
const { allPackEntitlements, resolvePackLicence } = require('./paid-packs');
const { LICENSED_MODULES, isLicensed, entitlementFor } = require('./licensed-modules-catalog');

const KEY_ENV_VAR = 'GATETEST_API_KEY';
const NOT_CHECKED_NO_KEY = `No-Slop Gate needs a GateTest key (${siteUrl('/pricing').replace(/^https?:\/\//, '')})`;

/**
 * The licensed modules whose absence makes THIS run NOT CHECKED (Doctrine 1,
 * issue #19550): the module the caller asked for by name, or the modules of
 * the suite named after their entitlement (`--suite no-slop`: the licensed
 * module is the suite's reason to exist). A broad suite (quick, standard,
 * full) that merely contains a licensed module is not affected.
 *
 * @param {{ suite?: string|null, moduleName?: string|null }} ctx
 * @returns {string[]}
 */
function requiredLicensedModules({ suite, moduleName, requestedModules } = {}) {
  if (moduleName && isLicensed(moduleName)) return [moduleName];
  // An explicit module list (MCP scan_local `modules`, crawl selection): every
  // licensed module in it was asked for by name, so its absence is NOT CHECKED.
  if (Array.isArray(requestedModules) && requestedModules.length) {
    const named = requestedModules.filter(isLicensed);
    if (named.length) return named;
  }
  if (suite) return Object.keys(LICENSED_MODULES).filter((m) => LICENSED_MODULES[m] === suite);
  return [];
}

function allEntitlements() {
  // Module entitlements plus every paid pack's (`pack:<id>`, ./paid-packs.js).
  return new Set([...Object.values(LICENSED_MODULES), ...allPackEntitlements()]);
}

/**
 * First-party grant for OUR OWN scripts (the precision corpus, the determinism
 * check, the head-to-head), which scan third-party code whose config carries
 * no owner. It is a process-local function call, not an environment variable,
 * a flag or a config key, so a customer cannot reach it from the CLI; only
 * `scripts/lib/first-party-cli.js` (repository code) calls it. A hosted run
 * ignores it (resolveEntitlements checks the hosted grant first).
 */
let firstPartyGranted = false;
function grantFirstParty() {
  firstPartyGranted = true;
}

/** Read-only view for in-process gates that cannot await a resolver (the pack runner). */
function isFirstPartyGranted() {
  return firstPartyGranted;
}

/** Test-only: drop the in-process first-party grant. */
function _revokeFirstParty() {
  firstPartyGranted = false;
}

function none(notChecked, keyReason = null) {
  return { entitlements: new Set(), source: 'none', notChecked, keyReason };
}

/**
 * Resolve this run's entitlements once.
 * Precedence: hosted dispatcher, first-party script grant, GATETEST_API_KEY /
 * GATETEST_OFFLINE_ENTITLEMENT_TOKEN, none.
 *
 * @param {object} args
 * @param {Record<string,string|undefined>} [args.env]
 * (a `config` argument is accepted and ignored: a config owner marker grants nothing)
 * @param {{ hosted?: boolean, licensedModules?: string[] }} [args.hosted] the runner options
 * @param {Function} [args.fetch] test seam for the verifier call
 * @param {string} [args.baseUrl]
 * @param {number|string|Date} [args.now] test seam for offline token clock evaluation
 * @returns {Promise<{ entitlements: Set<string>, source: 'hosted'|'key'|'offline_token'|'pack_licence'|'first-party'|'none', notChecked: string|null, keyReason?: string|null }>}
 */
async function resolveEntitlements({ env = process.env, hosted, fetch, baseUrl, now } = {}) {
  const opts = hosted || {};
  if (Array.isArray(opts.licensedModules)) {
    const entitlements = new Set(opts.licensedModules.filter(isLicensed).map(entitlementFor));
    return { entitlements, source: 'hosted', notChecked: entitlements.size ? null : NOT_CHECKED_NO_KEY };
  }
  // A hosted run without a tier grant has none: the environment and a
  // customer-written config are not evidence of a licence there.
  if (opts.hosted === true) return none(NOT_CHECKED_NO_KEY);

  if (firstPartyGranted) return { entitlements: allEntitlements(), source: 'first-party', notChecked: null };

  // A `.gatetest.json` owner marker is customer-writable text and grants nothing.
  // Our own CI and scripts take the first-party grant in-process (scripts/lib/first-party-cli.js).
  const key = env && typeof env[KEY_ENV_VAR] === 'string' ? env[KEY_ENV_VAR].trim() : '';
  const offlineToken = env && typeof env[licenseClient.OFFLINE_TOKEN_ENV_VAR] === 'string'
    ? env[licenseClient.OFFLINE_TOKEN_ENV_VAR].trim() : '';
  // A purchased pack licence (signed, offline-verifiable) grants its pack(s) on top of any key.
  const packLic = resolvePackLicence(env);
  if (key || offlineToken) {
    const verdict = await licenseClient.verify(key, { fetch, baseUrl, env, now });
    if (verdict.ok) {
      const source = verdict.source === 'offline_token' ? 'offline_token' : 'key';
      return {
        entitlements: new Set([...verdict.entitlements, ...packLic.entitlements]),
        source,
        notChecked: null,
        ...(packLic.reason ? { keyReason: packLic.reason } : {}),
        ...(verdict.grace ? { grace: true, warning: verdict.warning || null } : {}),
      };
    }
    const notChecked = `No-Slop Gate: ${verdict.reason.replace(/^not checked: /, '')}`;
    const keyReason = packLic.reason ? `${verdict.reason}; ${packLic.reason}` : verdict.reason;
    if (packLic.entitlements.size) {
      return { entitlements: packLic.entitlements, source: 'pack_licence', notChecked, keyReason };
    }
    return none(notChecked, keyReason);
  }
  if (packLic.entitlements.size) {
    return { entitlements: packLic.entitlements, source: 'pack_licence', notChecked: NOT_CHECKED_NO_KEY, keyReason: packLic.reason };
  }
  return none(NOT_CHECKED_NO_KEY, packLic.reason);
}

module.exports = { grantFirstParty, isFirstPartyGranted, _revokeFirstParty, allEntitlements, LICENSED_MODULES, KEY_ENV_VAR, NOT_CHECKED_NO_KEY, isLicensed, entitlementFor, requiredLicensedModules, resolveEntitlements };
