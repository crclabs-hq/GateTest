'use strict';
/**
 * MCP Subscription store — the $29/mo "MCP" tier's persistence layer.
 *
 *   mcp_subscriptions(
 *     id                     BIGSERIAL PRIMARY KEY,
 *     stripe_subscription_id TEXT UNIQUE NOT NULL,
 *     stripe_customer_id     TEXT,
 *     api_key                TEXT UNIQUE,            -- RETIRED (migration 0011): never written or read; legacy rows keep it until the follow-up nulls it
 *     api_key_hash           TEXT UNIQUE,            -- sha256 hex of the gtmcp_<64 hex> key: the only form of the key stored
 *     api_key_prefix         TEXT,                   -- first 10 characters, for display and support
 *     key_emailed_at         TIMESTAMPTZ,            -- set once the key reached the customer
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
const { hashCredential, credentialPrefix } = require('./credential-hash');

/** The key columns are migration 0011's: every read and write of them asks the ledger for it. */
const KEY_HASH_SCHEMA_VERSION = 11;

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
  await assertSchema(KEY_HASH_SCHEMA_VERSION);
}

/** The upsert reads stripe_subscription_lifecycle (migration 0004) and writes the key columns (0011). */
const UPSERT_SCHEMA_VERSION = KEY_HASH_SCHEMA_VERSION;

/**
 * Create-or-update an MCP subscription record (idempotent on stripe_subscription_id: Stripe
 * retries webhooks). Only the key's hash and prefix are stored; the raw key is never written.
 *
 * On conflict the status is preserved (a replayed or late activation never moves a subscription
 * backwards; only setMcpSubscriptionStatus, fed by the lifecycle events, changes it). The key
 * follows the No-Slop rule: once it has been e-mailed (key_emailed_at) a replay never replaces it;
 * before that (the e-mail failed, Stripe is retrying) the new key replaces the undelivered one.
 * The caller delivers `apiKey` only when `keyIsCurrent` is true and `keyEmailedAt` is null, then
 * calls markKeyEmailed.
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
  const hash = hashCredential(apiKey);
  await assertSchema(UPSERT_SCHEMA_VERSION);
  const rows = await sql`INSERT INTO mcp_subscriptions
      (stripe_subscription_id, stripe_customer_id, api_key_hash, api_key_prefix, status, customer_email)
    SELECT ${stripeSubscriptionId}::text, ${stripeCustomerId || null}::text, ${hash}::text, ${credentialPrefix(apiKey)}::text,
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
      api_key_hash       = CASE WHEN mcp_subscriptions.key_emailed_at IS NULL
                                THEN EXCLUDED.api_key_hash ELSE mcp_subscriptions.api_key_hash END,
      api_key_prefix     = CASE WHEN mcp_subscriptions.key_emailed_at IS NULL
                                THEN EXCLUDED.api_key_prefix ELSE mcp_subscriptions.api_key_prefix END,
      updated_at         = NOW()
    RETURNING id, stripe_subscription_id, api_key_hash, key_emailed_at, status`;
  const row = rows && rows[0];
  if (!row) return null;
  return {
    id: row.id,
    stripe_subscription_id: row.stripe_subscription_id,
    status: row.status,
    keyIsCurrent: row.api_key_hash === hash,
    keyEmailedAt: row.key_emailed_at || null,
  };
}

/** Record that the key e-mail was accepted by the mail provider. */
async function markKeyEmailed(sql, stripeSubscriptionId) {
  if (!sql || typeof sql !== 'function') throw new Error('sql is required');
  if (!stripeSubscriptionId) throw new Error('stripeSubscriptionId is required');
  await ensureSchema(sql);
  const rows = await sql`UPDATE mcp_subscriptions
    SET key_emailed_at = NOW(), updated_at = NOW()
    WHERE stripe_subscription_id = ${stripeSubscriptionId}
    RETURNING id`;
  return Boolean(rows && rows[0]);
}

/**
 * Replace a subscription's key with a fresh one (the lost-key path). Returns the new key ONCE
 * (the caller delivers it; only its hash and prefix are stored) and the address it belongs to,
 * or null for an unknown subscription. The old key stops verifying in the same statement.
 * key_emailed_at is cleared until the caller records delivery with markKeyEmailed.
 */
async function rotateMcpKey(sql, stripeSubscriptionId) {
  if (!sql || typeof sql !== 'function') throw new Error('sql is required');
  if (!stripeSubscriptionId) throw new Error('stripeSubscriptionId is required');
  await ensureSchema(sql);
  const apiKey = generateApiKey();
  const rows = await sql`UPDATE mcp_subscriptions
    SET api_key_hash = ${hashCredential(apiKey)}, api_key_prefix = ${credentialPrefix(apiKey)},
        key_emailed_at = NULL, updated_at = NOW()
    WHERE stripe_subscription_id = ${stripeSubscriptionId}
    RETURNING id, status, customer_email`;
  const row = rows && rows[0];
  return row ? { apiKey, status: row.status, customerEmail: row.customer_email || null, keyHint: credentialPrefix(apiKey) } : null;
}

/** Subscriptions with the key masked (prefix only): never the key or its hash. */
async function listMcpSubscriptions(sql, limit = 200) {
  if (!sql || typeof sql !== 'function') throw new Error('sql is required');
  await ensureSchema(sql);
  const rows = await sql`SELECT stripe_subscription_id, status, customer_email, api_key_prefix, key_emailed_at, created_at
    FROM mcp_subscriptions ORDER BY created_at DESC LIMIT ${Math.max(1, Math.min(500, Number(limit) || 200))}`;
  return (rows || []).map((r) => ({
    stripeSubscriptionId: r.stripe_subscription_id,
    status: r.status,
    customerEmail: r.customer_email || null,
    keyHint: r.api_key_prefix ? `${r.api_key_prefix}...` : null,
    keyEmailedAt: r.key_emailed_at || null,
  }));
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
    WHERE api_key_hash = ${hashCredential(apiKey)}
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
  markKeyEmailed,
  rotateMcpKey,
  listMcpSubscriptions,
  findByApiKey,
  setMcpSubscriptionStatus,
};
