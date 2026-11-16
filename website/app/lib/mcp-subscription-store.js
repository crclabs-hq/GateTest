'use strict';
/**
 * MCP Subscription store — the $29/mo "MCP" tier's persistence layer.
 *
 *   mcp_subscriptions(
 *     id                     BIGSERIAL PRIMARY KEY,
 *     stripe_subscription_id TEXT UNIQUE NOT NULL,
 *     stripe_customer_id     TEXT,
 *     api_key                TEXT UNIQUE NOT NULL,   -- gtmcp_<64 hex>
 *     status                 TEXT NOT NULL,          -- 'active' | 'past_due' | 'canceled'
 *     customer_email         TEXT,
 *     created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 *     updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
 *   )
 *
 * Same conventions as continuous-subscription-store.js: the caller
 * injects the Neon tagged-template `sql` so unit tests run against a
 * recorder. Every helper is serverless-safe (single queries, no state).
 */

const crypto = require('crypto');

const { assertSchema } = require('./migrate/require-schema');

/**
 * Generate a cryptographically random MCP API key.
 * Format: gtmcp_<64 hex chars>  (70 chars total)
 */
function generateApiKey() {
  return `gtmcp_${crypto.randomBytes(32).toString('hex')}`;
}

const VALID_STATUSES = new Set(['active', 'past_due', 'canceled']);

/** The table and index are owned by website/migrations/schema (ADR-003); a database behind it throws schema_not_checked. */
async function ensureSchema() {
  await assertSchema(1);
}

/** The upsert reads stripe_subscription_lifecycle, which migration 0004 owns. */
const UPSERT_SCHEMA_VERSION = 4;

/**
 * Create-or-update an MCP subscription record (idempotent on
 * stripe_subscription_id — Stripe retries webhooks).
 *
 * On conflict, the api_key AND the status are preserved: the key is never
 * rotated by a webhook retry, and a replayed or late activation never moves a
 * subscription backwards (only setMcpSubscriptionStatus, fed by the lifecycle
 * events, changes status). The RETURNED api_key is the stored one: callers must
 * deliver that key, never the one they generated.
 *
 * Never re-activates a cancellation, enforced by this one statement rather than a prior read:
 * when stripe_subscription_lifecycle holds a cancellation at or after `notCancelledSince` (unix
 * seconds; omitted = any recorded cancellation) the row is written, or moved to, 'canceled'.
 * Callers read the returned status and deliver no key for a 'canceled' row.
 */
async function upsertMcpSubscription(sql, opts) {
  const { stripeSubscriptionId, stripeCustomerId, apiKey, status, customerEmail, notCancelledSince } = opts || {};
  if (!sql || typeof sql !== 'function') throw new Error('sql is required');
  if (!stripeSubscriptionId) throw new Error('stripeSubscriptionId is required');
  if (!apiKey) throw new Error('apiKey is required');
  const safeStatus = VALID_STATUSES.has(status) ? status : 'active';
  const since = Number.isFinite(notCancelledSince) ? Math.floor(notCancelledSince) : 0;
  await assertSchema(UPSERT_SCHEMA_VERSION);
  const rows = await sql`INSERT INTO mcp_subscriptions
      (stripe_subscription_id, stripe_customer_id, api_key, status, customer_email)
    SELECT ${stripeSubscriptionId}::text, ${stripeCustomerId || null}::text, ${apiKey}::text,
      CASE WHEN EXISTS (SELECT 1 FROM stripe_subscription_lifecycle l
                        WHERE l.stripe_subscription_id = ${stripeSubscriptionId}::text
                          AND l.status = 'canceled' AND l.last_event_at >= ${since}::bigint)
           THEN 'canceled' ELSE ${safeStatus}::text END,
      ${customerEmail || null}::text
    ON CONFLICT (stripe_subscription_id) DO UPDATE SET
      stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, mcp_subscriptions.stripe_customer_id),
      status             = CASE WHEN EXCLUDED.status = 'canceled' THEN 'canceled'
                                ELSE mcp_subscriptions.status END,
      customer_email     = COALESCE(EXCLUDED.customer_email, mcp_subscriptions.customer_email),
      updated_at         = NOW()
    RETURNING id, stripe_subscription_id, api_key, status`;
  return rows && rows[0] ? rows[0] : null;
}

/**
 * Look up a subscription by API key.
 * Returns { stripeSubscriptionId, status, customerEmail } or null (unknown key).
 * Used by /api/mcp/validate and the hosted-MCP fix entitlement (mcp-fix-entitlement.js).
 */
async function findByApiKey(sql, apiKey) {
  if (!sql || typeof sql !== 'function') throw new Error('sql is required');
  if (!apiKey) return null;
  await ensureSchema(sql);
  const rows = await sql`SELECT stripe_subscription_id, status, customer_email
    FROM mcp_subscriptions
    WHERE api_key = ${apiKey}
    LIMIT 1`;
  return rows && rows[0]
    ? { stripeSubscriptionId: rows[0].stripe_subscription_id, status: rows[0].status, customerEmail: rows[0].customer_email || null }
    : null;
}

/** Sync status from Stripe subscription lifecycle webhooks. */
async function setMcpSubscriptionStatus(sql, stripeSubscriptionId, status) {
  if (!sql || typeof sql !== 'function') throw new Error('sql is required');
  if (!stripeSubscriptionId) throw new Error('stripeSubscriptionId is required');
  if (!VALID_STATUSES.has(status)) throw new Error(`invalid status: ${status}`);
  await ensureSchema(sql);
  const rows = await sql`UPDATE mcp_subscriptions
    SET status = ${status}, updated_at = NOW()
    WHERE stripe_subscription_id = ${stripeSubscriptionId}
    RETURNING id, stripe_subscription_id, status`;
  return rows && rows[0] ? rows[0] : null;
}

module.exports = {
  generateApiKey,
  ensureSchema,
  upsertMcpSubscription,
  findByApiKey,
  setMcpSubscriptionStatus,
};
