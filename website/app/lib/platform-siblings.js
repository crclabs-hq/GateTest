/**
 * Cross-product platform registry — ONE definition of where each sibling
 * product's status API lives.
 *
 * Why this file exists: the same three URLs were written out twice, in
 * `app/api/platform-status/route.ts` (the PUBLIC map every client and sibling
 * discovers us through) and `app/api/admin/platform-siblings/route.ts` (the
 * admin health aggregator). They drifted, in the worst possible direction:
 *
 *   - 2026-07-27 someone measured the platform's (then Vapron's) site-host
 *     `/api/platform-status` → 404, found the real endpoint on its API host,
 *     and fixed *the admin copy*, leaving a comment explaining the 404.
 *   - The public copy kept serving the site-host `/api/platform-status` URL.
 *     Re-measured 2026-09-01: still 404. So for five weeks our public platform
 *     map pointed anyone discovering Vapron through GateTest at a dead URL,
 *     while a file two directories away documented that it was dead.
 *
 * Knowing a URL is broken in one file and advertising it in another is the
 * defect. The fix is not "update the second copy" — it is to stop having a
 * second copy. Both routes import this module; `tests/platform-siblings.test.js`
 * fails if a sibling URL literal reappears in either route.
 *
 * `requiresAuth` is deliberately part of the record: Vapron's platform API
 * answers 401 (`KEY_MISSING`, wants `Authorization: Bearer vpk_live_…`) rather
 * than serving health anonymously. A consumer that treats every entry here as
 * an anonymously-pollable health URL will read that 401 as "Vapron is down".
 * The flag lets a caller tell "unreachable" apart from "reachable, needs a key".
 */

// resolveSiteUrl (not siteUrl) because it accepts an env object. siteUrl()
// closes over an origin resolved once at module load, which cannot be
// exercised in a test and cannot follow an env change after boot.
const { resolveSiteUrl } = require('./site-url');
const { DEFAULT_GIT_HOST_URL } = require('./git-host-config');

/**
 * Ordered registry. `defaultUrl: null` means the URL is derived at call time
 * (our own entry follows the canonical-domain env var — never a literal, per
 * the Bible's THE DOMAIN rule).
 *
 * Measurements below are from 2026-09-01 and are the reason each URL is what
 * it is. Re-measure before changing one; do not "tidy" a URL because it looks
 * inconsistent with the others.
 */
const {
  PLATFORM_ID,
  PLATFORM_NAME,
  PLATFORM_DEFAULTS,
  platformEnvNames,
} = require('./platform-config');

const SIBLING_REGISTRY = [
  {
    // Id, name and default URL come from platform-config.js — the platform
    // was renamed (Vapron → Tallrig, 2026-09-14; defaults flipped 2026-09-15)
    // and any further move is an env change.
    id: PLATFORM_ID,
    name: PLATFORM_NAME,
    envVar: 'TALLRIG_STATUS_URL',
    /** Every env name honoured for the override, most-preferred first. */
    envVars: platformEnvNames('STATUS_URL'),
    // History, because this URL has been wrong before:
    //   2026-09-01 (pre-rename hosts): site and API-host /api/platform-status
    //     → 404; site /api/health/status → 200, public, `overall`.
    //   2026-09-15 and 2026-10-07: tallrig.com/api/health/status → 200;
    //     tallrig.com/api/platform-status → 404 (not yet shipped).
    //   2026-10-08: tallrig.com/api/platform-status → 200, public,
    //     {product:"tallrig", version, commit:"7f3ec48", healthy:true,
    //     timestamp, siblings} — Tallrig shipped the contract
    //     (apps/api/src/routes/platform-status.ts; `healthy` is its public
    //     verdict, overall === "ok"). So the default now follows the same
    //     contract as the other two siblings.
    //
    // The trap that cost us before: <api-host>/api/platform/... answers 401
    // for EVERY path (the auth gate fires before routing — an invented
    // /api/platform/DEFINITELY-NOT-A-ROUTE-zzz999 → 401 too). A 401 from that
    // tree is evidence of nothing; never point this entry there.
    //
    // /api/health/status still works as an override (TALLRIG_STATUS_URL): it
    // carries `overall` + `checks` instead of `healthy`, and every reader
    // (admin/platform-siblings, health/deep) accepts both dialects.
    // NOT `/api/health` — that is a bare liveness ping with nothing in it.
    defaultUrl: PLATFORM_DEFAULTS.statusUrl,
    requiresAuth: false,
  },
  {
    id: 'gluecron',
    name: 'Gluecron',
    envVar: 'MERJAX_STATUS_URL',
    /** MERJAX_STATUS_URL first, the legacy name still honoured. */
    envVars: ['MERJAX_STATUS_URL', 'GLUECRON_STATUS_URL'],
    // Resolves to <box-ip> — the same host GateTest production runs on.
    // gluecron.com is the one Gluecron host; the old second instance under
    // the legacy platform domain is retired (Tallrig docs/CURRENT.md). Do not
    // repoint this without re-measuring DNS.
    defaultUrl: `${DEFAULT_GIT_HOST_URL}/api/platform-status`,
    requiresAuth: false,
  },
  {
    id: 'gatetest',
    name: 'GateTest',
    envVar: 'GATETEST_STATUS_URL',
    defaultUrl: null, // derived — see resolveSiblingUrl
    requiresAuth: false,
  },
];

/** Path of our own status endpoint, used to derive the self entry. */
const SELF_STATUS_PATH = '/api/platform-status';

/**
 * Resolve one sibling's status URL. An explicit env var always wins, so a
 * staging or self-hosted deployment can repoint without a code change.
 */
function resolveSiblingUrl(sibling, env = process.env) {
  const names = Array.isArray(sibling.envVars) && sibling.envVars.length ? sibling.envVars : [sibling.envVar];
  for (const name of names) {
    const override = env[name];
    if (override) return override;
  }
  if (sibling.defaultUrl) return sibling.defaultUrl;
  // Our own entry is derived, never typed — it was a `https://gatetest.ai`
  // literal once, and production served that dead domain here long after the
  // domain moved, sending clients to NXDOMAIN.
  return `${resolveSiteUrl(env)}${SELF_STATUS_PATH}`;
}

/**
 * The public `siblings` map: { id -> url }.
 *
 * Shape is a flat string map on purpose — it is a published contract that
 * other products already consume. Richer per-sibling metadata belongs on
 * SIBLING_REGISTRY, not in this response.
 */
function siblingUrlMap(env = process.env) {
  const map = {};
  for (const sibling of SIBLING_REGISTRY) {
    map[sibling.id] = resolveSiblingUrl(sibling, env);
  }
  return map;
}

module.exports = {
  SIBLING_REGISTRY,
  SELF_STATUS_PATH,
  resolveSiblingUrl,
  siblingUrlMap,
};
