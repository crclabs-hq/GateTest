'use strict';
/**
 * account_audit_credits store (GT-C.8; table: migration 0022). One credit per paid one-time audit in a
 * purchase. Every query is parameterised and scoped by account_scope. Spending is ONE conditional
 * UPDATE (spent_at IS NULL) on the oldest unspent credit, locked with SKIP LOCKED, so concurrent
 * redemptions each take a different credit or none: a credit is never spent twice.
 */
const { normalizeAccountScope } = require('./account-entitlements-store');

const SKU_PATTERN = /^[a-z0-9][a-z0-9_-]{0,79}$/;

function requireSql(sql) { if (typeof sql !== 'function') throw new Error('sql is required'); }

/** Grant one credit; idempotent per (account, sku, session). */
async function grantCredit(sql, { accountScope, sku, stripeSessionId }) {
  requireSql(sql);
  const scope = normalizeAccountScope(accountScope);
  if (!scope || !SKU_PATTERN.test(String(sku || '')) || !stripeSessionId) throw new Error('invalid account scope, sku or session');
  const rows = await sql`INSERT INTO account_audit_credits (account_scope, sku, stripe_session_id)
    VALUES (${scope}, ${sku}, ${stripeSessionId})
    ON CONFLICT (account_scope, sku, stripe_session_id) DO NOTHING RETURNING id`;
  return rows.length === 1;
}

/** Spend exactly one unspent credit for this account and sku. Returns the credit id, or null when there is none. */
async function spendCredit(sql, accountScope, sku, queueEventPrefix) {
  requireSql(sql);
  const scope = normalizeAccountScope(accountScope);
  if (!scope || !SKU_PATTERN.test(String(sku || ''))) return null;
  const rows = await sql`UPDATE account_audit_credits SET spent_at = NOW(), spent_queue_event_id = ${queueEventPrefix} || id::text
    WHERE id = (SELECT id FROM account_audit_credits WHERE account_scope = ${scope} AND sku = ${sku} AND spent_at IS NULL
                ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
      AND account_scope = ${scope} AND spent_at IS NULL
    RETURNING id, spent_queue_event_id`;
  return rows[0] ? { id: Number(rows[0].id), eventId: rows[0].spent_queue_event_id } : null;
}

/** Give a credit back (the scan could not be queued). Scoped and conditional: only a credit this account spent. */
async function refundCredit(sql, accountScope, creditId) {
  requireSql(sql);
  const scope = normalizeAccountScope(accountScope);
  if (!scope) return false;
  const rows = await sql`UPDATE account_audit_credits SET spent_at = NULL, spent_queue_event_id = NULL
    WHERE id = ${creditId} AND account_scope = ${scope} AND spent_at IS NOT NULL RETURNING id`;
  return rows.length === 1;
}

/** Unspent credits per sku for this account only. */
async function listCredits(sql, accountScope) {
  requireSql(sql);
  const scope = normalizeAccountScope(accountScope);
  if (!scope) return [];
  const rows = await sql`SELECT sku, COUNT(*)::int AS count FROM account_audit_credits
    WHERE account_scope = ${scope} AND spent_at IS NULL GROUP BY sku ORDER BY sku`;
  return rows.map((r) => ({ sku: r.sku, count: Number(r.count) }));
}

module.exports = { grantCredit, spendCredit, refundCredit, listCredits };
