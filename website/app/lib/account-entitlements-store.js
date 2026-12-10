'use strict';
/**
 * account_entitlements store (GT-C.6). Table: migration 0021. Every query is parameterised and
 * scoped by account_scope; the caller injects the tagged-template `sql`. No state in this process.
 */

const SCOPE_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,199}$/;
const PACK_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/;

/** Lowercase account scope ('host/owner' or an owner), or null when invalid. */
function normalizeAccountScope(input) {
  if (typeof input !== 'string') return null;
  const v = input.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  return SCOPE_PATTERN.test(v) ? v : null;
}

function requireSql(sql) {
  if (typeof sql !== 'function') throw new Error('sql is required');
}

/** Grant one pack for one purchase. Idempotent per (account, pack, session). Returns the row. */
async function grantEntitlement(sql, g) {
  requireSql(sql);
  const scope = normalizeAccountScope(g.accountScope);
  if (!scope || !PACK_PATTERN.test(String(g.packId || ''))) throw new Error('invalid account scope or pack id');
  const licence = g.licence ? JSON.stringify(g.licence) : null;
  const rows = await sql`INSERT INTO account_entitlements
      (account_scope, pack_id, source_sku, stripe_session_id, stripe_subscription_id, licence)
    VALUES (${scope}, ${g.packId}, ${g.sourceSku}, ${g.stripeSessionId}, ${g.stripeSubscriptionId || null}, ${licence}::jsonb)
    ON CONFLICT (account_scope, pack_id, stripe_session_id)
    DO UPDATE SET licence = COALESCE(account_entitlements.licence, EXCLUDED.licence)
    RETURNING account_scope, pack_id, status, stripe_subscription_id, (licence IS NOT NULL) AS licensed`;
  return rows[0] || null;
}

/** Revoke every active entitlement bought under this subscription. Returns the revoked pack ids. */
async function revokeBySubscription(sql, stripeSubscriptionId) {
  requireSql(sql);
  if (!stripeSubscriptionId) return [];
  const rows = await sql`UPDATE account_entitlements SET status = 'revoked', revoked_at = NOW()
    WHERE stripe_subscription_id = ${stripeSubscriptionId} AND status = 'active'
    RETURNING account_scope, pack_id`;
  return rows.map((r) => r.pack_id);
}

/** Active pack ids for this account only; an invalid scope sees nothing. */
async function listActivePacks(sql, accountScope) {
  requireSql(sql);
  const scope = normalizeAccountScope(accountScope);
  if (!scope) return [];
  const rows = await sql`SELECT pack_id FROM account_entitlements
    WHERE account_scope = ${scope} AND status = 'active' ORDER BY pack_id`;
  return rows.map((r) => r.pack_id);
}

/** Distinct live subscription ids behind this account's active entitlements (tenant-scoped). */
async function listActiveSubscriptions(sql, accountScope) {
  requireSql(sql);
  const scope = normalizeAccountScope(accountScope);
  if (!scope) return [];
  const rows = await sql`SELECT DISTINCT stripe_subscription_id FROM account_entitlements
    WHERE account_scope = ${scope} AND status = 'active' AND stripe_subscription_id IS NOT NULL
    ORDER BY stripe_subscription_id`;
  return rows.map((r) => r.stripe_subscription_id);
}

async function hasEntitlement(sql, accountScope, packId) {
  return (await listActivePacks(sql, accountScope)).includes(packId);
}

module.exports = { normalizeAccountScope, grantEntitlement, revokeBySubscription, listActivePacks, listActiveSubscriptions, hasEntitlement };
