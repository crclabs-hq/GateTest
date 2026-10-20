'use strict';

/**
 * The platform GateTest runs on and dispatches to — ONE definition.
 *
 * The platform was renamed Vapron → Tallrig ("vapron is no longer, we've had
 * a name change to Tallrig.com" — Craig, 2026-09-14). Measured 2026-09-15:
 *   https://tallrig.com/                       → 200, body "Tallrig",
 *                                                 footer naming a company
 *                                                 (not registered — Craig
 *                                                 2026-10-16; never repeated here)
 *   https://api.tallrig.com/api/health         → 200 {"status":"ok"}
 *   https://tallrig.com/api/health/status      → 200, public, `overall`
 *   https://tallrig.com/api/platform/email/send → 401 (key-gated, exists)
 *   https://tallrig.net                        → TLS not served yet
 * Re-measured 2026-10-07: tallrig.com, api.tallrig.com/api/health and
 * tallrig.com/api/health/status → 200, served from 64.177.13.38.
 * Measured 2026-10-08: https://tallrig.com/api/platform-status → 200
 * {product:"tallrig", version, commit:"7f3ec48", healthy:true, timestamp,
 * siblings} — Tallrig now serves the cross-repo contract
 * (docs/PLATFORM_STATUS.md), so `statusUrl` points there.
 * So the defaults below are Tallrig's. The platform's first domain is retired
 * (Craig, 2026-10-07; docs/CURRENT.md on Tallrig's Main lists every retired
 * name — config/retired-names.json is our vendored copy); the Vapron names are
 * a legacy alias, still served from box B so existing links and integrations
 * keep working — new references use the Tallrig values below. The env
 * precedence keeps VAPRON_* and the oldest prefix readable so a box that has
 * not renamed its variables keeps working (docs/ops/tallrig-cutover.md).
 *
 * Every hostname and the product name is read HERE and the override is an
 * env change on the box — no literal anywhere else, no rebuild-to-rename
 * (doctrine §4: one definition, imported). Same shape as site-url.js for
 * gatetest.io.
 *
 * Env precedence (the order the platform's own SDK uses):
 *   TALLRIG_<NAME> → VAPRON_<NAME> (deprecated) → CRONTECH_<NAME> (legacy) → default
 *
 * Client-visible values (`NEXT_PUBLIC_*`) are read as static member
 * expressions so Next.js inlines them into client bundles at build time —
 * do not read them through a helper or a computed key.
 *
 * Zero-dependency on purpose: required by plain CJS (mail-transport.js,
 * platform-siblings.js, integrations/smoke/empire-smoke.js, scripts/ops)
 * and by TS routes alike.
 */

/** Today's values (Tallrig, measured live 2026-09-15 — see the header). */
const PLATFORM_DEFAULTS = Object.freeze({
  id: 'tallrig',
  name: 'Tallrig',
  /**
   * The trading name, NOT a registered company — the company "doesn't exist
   * yet" (Craig, 2026-10-16). A registered-entity name reaches the
   * /legal pages only through NEXT_PUBLIC_PLATFORM_ENTITY, set on the box once
   * the company exists — never as a default typed here
   * (tests/legal-entity-unregistered.test.js).
   */
  entity: 'Tallrig',
  siteUrl: 'https://tallrig.com',
  apiUrl: 'https://api.tallrig.com',
  mailUrl: 'https://tallrig.com/api/platform/email/send',
  /**
   * The cross-repo /api/platform-status contract: `healthy` is Tallrig's
   * public verdict (overall === "ok"; degraded or unknown → false). The
   * richer /api/health/status (`overall` + `checks`) stays reachable through
   * TALLRIG_STATUS_URL, and every reader here accepts both dialects.
   */
  statusUrl: 'https://tallrig.com/api/platform-status',
  /**
   * systemd unit prefix on the box: <prefix>-web, <prefix>-api,
   * <prefix>-bun-gateway. The units' rename is the platform's release, not
   * ours; heal/ssh still falls back to the vapron-* unit names, and
   * PLATFORM_SERVICE_PREFIX=vapron restores the old prefix if the box has
   * not renamed them yet.
   */
  servicePrefix: 'tallrig',
  /** The platform's canonical bare host (PLATFORM_CANONICAL_HOST overrides). */
  canonicalHost: 'tallrig.com',
});

/** Env-var prefixes in precedence order. VAPRON_ is the pre-rename name, CRONTECH_ the one before that. */
const ENV_PREFIXES = Object.freeze(['TALLRIG_', 'VAPRON_', 'CRONTECH_']);

function normaliseOrigin(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    return new URL(withScheme).origin;
  } catch {
    return null;
  }
}

/**
 * The first set value of TALLRIG_<name>, VAPRON_<name>, CRONTECH_<name>.
 * @param {string} name   e.g. 'BASE_URL', 'API_TOKEN', 'DISPATCH_SECRET'
 * @param {Record<string, string|undefined>} [env]
 * @returns {string|undefined}
 */
function platformEnv(name, env = process.env) {
  for (const prefix of ENV_PREFIXES) {
    // The key is built here, so no static reader can see it — the marker
    // tells envVars every declared TALLRIG_/VAPRON_/CRONTECH_ key is read.
    // env: TALLRIG_* VAPRON_* CRONTECH_*
    const v = env[`${prefix}${name}`];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return undefined;
}

/** All aliases for a canonical TALLRIG_<name>, most-preferred first. */
function platformEnvNames(name) {
  return ENV_PREFIXES.map((p) => `${p}${name}`);
}

// ── Client-visible (inlined at build): the product name and links ──────────
const PLATFORM_ID = (process.env.NEXT_PUBLIC_PLATFORM_ID || PLATFORM_DEFAULTS.id).trim();
const PLATFORM_NAME = (process.env.NEXT_PUBLIC_PLATFORM_NAME || PLATFORM_DEFAULTS.name).trim();
const PLATFORM_ENTITY = (process.env.NEXT_PUBLIC_PLATFORM_ENTITY || PLATFORM_DEFAULTS.entity).trim();
const PLATFORM_SITE_URL = normaliseOrigin(process.env.NEXT_PUBLIC_PLATFORM_URL) || PLATFORM_DEFAULTS.siteUrl;
const PLATFORM_API_URL = normaliseOrigin(process.env.NEXT_PUBLIC_PLATFORM_API_URL) || PLATFORM_DEFAULTS.apiUrl;
/** Bare host of the site, for copy like "tallrig.com →" and cert probes. */
const PLATFORM_HOST = new URL(PLATFORM_SITE_URL).hostname;

// ── Server-side, resolved per call so a deploy can repoint without a rebuild ─

/** Platform e-mail send endpoint. */
function platformMailUrl(env = process.env) {
  return platformEnv('MAIL_URL', env) || PLATFORM_DEFAULTS.mailUrl;
}

/** Public, unauthenticated health URL other products poll. */
function platformStatusUrl(env = process.env) {
  return platformEnv('STATUS_URL', env) || PLATFORM_DEFAULTS.statusUrl;
}

/** systemd unit prefix on the production box. */
function platformServicePrefix(env = process.env) {
  const v = env.PLATFORM_SERVICE_PREFIX;
  return typeof v === 'string' && /^[a-z][a-z0-9-]*$/.test(v.trim()) ? v.trim() : PLATFORM_DEFAULTS.servicePrefix;
}

/**
 * The platform's canonical bare host. Until 2026-10-07 this was the target
 * the legacy-domain redirect probe asserted; that probe was dropped when the
 * pre-rename domain was retired, and the value stays as the env-driven
 * canonical host.
 */
function platformCanonicalHost(env = process.env) {
  const v = env.PLATFORM_CANONICAL_HOST;
  if (typeof v === 'string' && v.trim()) return v.trim().toLowerCase();
  const site = normaliseOrigin(env.NEXT_PUBLIC_PLATFORM_URL);
  return site ? new URL(site).hostname : PLATFORM_DEFAULTS.canonicalHost;
}

/**
 * Which brand each platform variable is currently pointed at — names only,
 * never values — so /api/status can show mid-rename whether the box has
 * been flipped. `pointed_at` is the verdict for the three dispatch vars:
 * 'tallrig' when all three resolve from the current prefix, 'legacy' when
 * all three still resolve from a pre-rename prefix, 'mixed' when they do
 * not agree, 'unset' when none resolves. Pre-rename brand names are never
 * emitted.
 *
 * @param {Record<string, string|undefined>} [env]
 */
function platformPointing(env = process.env) {
  const brandOf = (name) => {
    for (const prefix of ENV_PREFIXES) {
      const v = env[`${prefix}${name}`];
      // Customer-visible output names the current brand or "legacy" — never
      // the pre-rename brand names (owner, 2026-09-25: nothing visible may
      // say Vapron; env aliases stay readable silently until their sunset).
      if (typeof v === 'string' && v.trim()) return prefix === ENV_PREFIXES[0] ? PLATFORM_ID : 'legacy';
    }
    return null;
  };
  const dispatch = { BASE_URL: brandOf('BASE_URL'), API_TOKEN: brandOf('API_TOKEN'), DISPATCH_SECRET: brandOf('DISPATCH_SECRET') };
  const brands = new Set(Object.values(dispatch));
  let pointedAt;
  if (brands.size === 1 && !brands.has(null)) [pointedAt] = brands;
  else if (brands.size === 1) pointedAt = 'unset';
  else pointedAt = 'mixed';
  return {
    name: PLATFORM_NAME,
    pointed_at: pointedAt,
    dispatch,
    mail_url: brandOf('MAIL_URL') || 'default',
    status_url: brandOf('STATUS_URL') || 'default',
  };
}

module.exports = {
  PLATFORM_DEFAULTS,
  platformPointing,
  ENV_PREFIXES,
  platformEnv,
  platformEnvNames,
  PLATFORM_ID,
  PLATFORM_NAME,
  PLATFORM_ENTITY,
  PLATFORM_SITE_URL,
  PLATFORM_API_URL,
  PLATFORM_HOST,
  platformMailUrl,
  platformStatusUrl,
  platformServicePrefix,
  platformCanonicalHost,
};
