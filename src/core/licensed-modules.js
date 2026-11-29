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

const { FIRST_PARTY_OWNER } = require('./admin-override');
const licenseClient = require('./license-client');
const { siteUrl } = require('./site-url');
const { allPackEntitlements } = require('./paid-packs');

/** module id -> entitlement. Add a licensed module here and nowhere else. */
const LICENSED_MODULES = Object.freeze({ noSlop: 'no-slop' });

const KEY_ENV_VAR = 'GATETEST_API_KEY';
const NOT_CHECKED_NO_KEY = `No-Slop Gate needs a GateTest key (${siteUrl('/pricing').replace(/^https?:\/\//, '')})`;

function isLicensed(moduleName) {
  return Object.prototype.hasOwnProperty.call(LICENSED_MODULES, moduleName);
}

function entitlementFor(moduleName) {
  return isLicensed(moduleName) ? LICENSED_MODULES[moduleName] : null;
}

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

function none(notChecked, keyReason = null) {
  return { entitlements: new Set(), source: 'none', notChecked, keyReason };
}

/**
 * Resolve this run's entitlements once.
 * Precedence: hosted dispatcher, first-party script grant, first-party owner, GATETEST_API_KEY, none.
 *
 * @param {object} args
 * @param {Record<string,string|undefined>} [args.env]
 * @param {{ get?: Function }} [args.config] the run's config (owner is read, never a key)
 * @param {{ hosted?: boolean, licensedModules?: string[] }} [args.hosted] the runner options
 * @param {Function} [args.fetch] test seam for the verifier call
 * @param {string} [args.baseUrl]
 * @returns {Promise<{ entitlements: Set<string>, source: 'hosted'|'key'|'owner'|'first-party'|'none', notChecked: string|null }>}
 */
async function resolveEntitlements({ env = process.env, config, hosted, fetch, baseUrl } = {}) {
  const opts = hosted || {};
  if (Array.isArray(opts.licensedModules)) {
    const entitlements = new Set(opts.licensedModules.filter(isLicensed).map(entitlementFor));
    return { entitlements, source: 'hosted', notChecked: entitlements.size ? null : NOT_CHECKED_NO_KEY };
  }
  // A hosted run without a tier grant has none: the environment and a
  // customer-written config are not evidence of a licence there.
  if (opts.hosted === true) return none(NOT_CHECKED_NO_KEY);

  if (firstPartyGranted) return { entitlements: allEntitlements(), source: 'first-party', notChecked: null };

  const owner = config && typeof config.get === 'function' ? config.get('owner') : null;
  if (typeof owner === 'string' && owner === FIRST_PARTY_OWNER) {
    return { entitlements: allEntitlements(), source: 'owner', notChecked: null };
  }
  const key = env && typeof env[KEY_ENV_VAR] === 'string' ? env[KEY_ENV_VAR].trim() : '';
  if (key) {
    const verdict = await licenseClient.verify(key, { fetch, baseUrl });
    if (verdict.ok) return { entitlements: new Set(verdict.entitlements), source: 'key', notChecked: null };
    return none(`No-Slop Gate: ${verdict.reason.replace(/^not checked: /, '')}`, verdict.reason);
  }
  return none(NOT_CHECKED_NO_KEY);
}

module.exports = { grantFirstParty, isFirstPartyGranted, allEntitlements, LICENSED_MODULES, KEY_ENV_VAR, NOT_CHECKED_NO_KEY, isLicensed, entitlementFor, requiredLicensedModules, resolveEntitlements };
