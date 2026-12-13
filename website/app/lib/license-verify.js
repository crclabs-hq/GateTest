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
const { resolveHostedPackEntitlements } = require('./pack-entitlement-reader');
// The entitlement string is the engine's: src/core/licensed-modules.js is its one home.
const { LICENSED_MODULES } = require('../../../src/core/licensed-modules');

const NO_SLOP_ENTITLEMENT = LICENSED_MODULES.noSlop;

const MCP_PREFIX = 'gtmcp_';
const MCP_KEY_LENGTH = 70;

const DENIED = Object.freeze({ status: 401, body: { ok: false, error: 'invalid or revoked key' } });
const UNAVAILABLE = Object.freeze({ status: 503, body: { ok: false, error: 'verification unavailable: not checked' } });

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

/** Active canonical `pack:<id>` entitlements across the authenticated key's account scopes, failing closed on DB error. */
async function packEntitlementsFor(sql, candidates) {
  const res = await resolveHostedPackEntitlements(sql, candidates);
  if (res.scopes.length === 0) return { ok: true, entitlements: [] };
  if (res.status !== 'ok') return { ok: false, entitlements: [] };
  return { ok: true, entitlements: res.entitlements };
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
      if (!packs.ok) return { status: UNAVAILABLE.status, body: { ...UNAVAILABLE.body } };
      // No fixed expiry: a subscription is valid while it is active, so the
      // caller verifies once per run and never caches past it.
      return { status: 200, body: { ok: true, entitlements: [NO_SLOP_ENTITLEMENT, ...packs.entitlements], org: row.ownerScope, expiresAt: null } };
    }
    const row = await mcp.findByApiKey(sql, key);
    if (!row || row.status !== 'active') return { status: DENIED.status, body: { ...DENIED.body } };
    const packs = await packEntitlementsFor(sql, [row.customerEmail]);
    if (!packs.ok) return { status: UNAVAILABLE.status, body: { ...UNAVAILABLE.body } };
    return { status: 200, body: { ok: true, entitlements: packs.entitlements, org: null, expiresAt: null } };
  } catch (err) {
    console.error('[license/verify] store unavailable:', err instanceof Error ? err.message : 'unknown');
    return { status: UNAVAILABLE.status, body: { ...UNAVAILABLE.body } };
  }
}

module.exports = { authenticateLicenseKey, bearerKey, keyFamily };
