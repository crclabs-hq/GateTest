'use strict';
/**
 * Licence verification: a GateTest API key in, its entitlements out.
 * The one verifier behind POST /api/v1/license/verify (ADR-011 section 2.6:
 * the enforced boundary is hosted, so this is the only place a key is judged).
 *
 *   gtns_  an active No-Slop Gate subscription -> entitlements ['no-slop'], the org
 *   gtmcp_ an active MCP subscription          -> entitlements [] (valid, but not
 *          a No-Slop entitlement: the engine then reports the module not checked)
 *   anything else, a canceled or past-due subscription -> 401, told apart from nothing
 *
 * A store failure is a 503, never a 401: "could not check" must not read as
 * "this key is bad", and must never read as a pass.
 */

const noSlop = require('./no-slop-gate-store');
const mcp = require('./mcp-subscription-store');
const entitlementsStore = require('./account-entitlements-store');
// The entitlement string is the engine's: src/core/licensed-modules.js is its one home.
const { LICENSED_MODULES } = require('../../../src/core/licensed-modules');
const { entitlementForPackId } = require('../../../src/core/paid-packs');

const NO_SLOP_ENTITLEMENT = LICENSED_MODULES.noSlop;

const MCP_PREFIX = 'gtmcp_';
const MCP_KEY_LENGTH = 70;

const DENIED = Object.freeze({ status: 401, body: { ok: false, error: 'invalid or revoked key' } });

/** The key from an Authorization header (`Bearer <key>`), or ''. */
function bearerKey(headerValue) {
  if (typeof headerValue !== 'string') return '';
  const m = /^Bearer\s+(\S+)\s*$/i.exec(headerValue.trim());
  return m ? m[1] : '';
}

/** Which family a key claims to be, judged by shape only: 'no-slop' | 'mcp' | null. */
function keyFamily(key) {
  if (noSlop.isNoSlopKey(key)) return 'no-slop';
  if (typeof key === 'string' && key.startsWith(MCP_PREFIX) && key.length === MCP_KEY_LENGTH) return 'mcp';
  return null;
}

/** Active `pack:<id>` entitlements across the authenticated key's account scopes, deduplicated. */
async function packEntitlementsFor(sql, candidates) {
  const scopes = [...new Set(candidates.map((c) => entitlementsStore.normalizeAccountScope(c)).filter(Boolean))];
  if (!scopes.length) return [];
  const lists = await Promise.all(scopes.map((s) => entitlementsStore.listActivePacks(sql, s)));
  const packs = new Set();
  for (const list of lists) {
    for (const id of list) {
      if (typeof id === 'string' && id) packs.add(entitlementForPackId(id));
    }
  }
  return [...packs].sort();
}

/**
 * @param {Function} sql
 * @param {string} key
 * @returns {Promise<{ status: number, body: Record<string, unknown> }>}
 */
async function authenticateLicenseKey(sql, key) {
  const family = keyFamily(key);
  if (!family) return { status: DENIED.status, body: { ...DENIED.body } };
  try {
    if (family === 'no-slop') {
      const row = await noSlop.findActiveByKey(sql, key);
      if (!row) return { status: DENIED.status, body: { ...DENIED.body } };
      // Self-serve checkout lets callers declare owner_scope without proving org ownership;
      // only admin-issued complimentary keys may resolve packs by ownerScope.
      const scopes = row.source === 'complimentary' ? [row.ownerScope, row.email] : [row.email];
      const packs = await packEntitlementsFor(sql, scopes);
      // No fixed expiry: a subscription is valid while it is active, so the
      // caller verifies once per run and never caches past it.
      return { status: 200, body: { ok: true, entitlements: [NO_SLOP_ENTITLEMENT, ...packs], org: row.ownerScope, expiresAt: null } };
    }
    const row = await mcp.findByApiKey(sql, key);
    if (!row || row.status !== 'active') return { status: DENIED.status, body: { ...DENIED.body } };
    const packs = await packEntitlementsFor(sql, [row.customerEmail]);
    return { status: 200, body: { ok: true, entitlements: packs, org: null, expiresAt: null } };
  } catch (err) {
    console.error('[license/verify] store unavailable:', err instanceof Error ? err.message : 'unknown');
    return { status: 503, body: { ok: false, error: 'verification unavailable: not checked' } };
  }
}

module.exports = { authenticateLicenseKey, bearerKey, keyFamily };
