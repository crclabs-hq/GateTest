'use strict';
/**
 * No-Slop Gate subscription store: the monthly per-org product's persistence
 * and its API-key vault (ADR-011).
 *
 *   no_slop_gate_subscriptions(
 *     id                     BIGSERIAL PRIMARY KEY,
 *     stripe_subscription_id TEXT UNIQUE NOT NULL,
 *     stripe_customer_id     TEXT,
 *     status                 TEXT NOT NULL,   -- 'active' | 'past_due' | 'canceled'
 *     owner_scope            TEXT NOT NULL,   -- 'host/owner', e.g. github.com/acme
 *     email                  TEXT,
 *     api_key_hash           TEXT UNIQUE NOT NULL,   -- sha256 hex of the gtns_ key
 *     key_prefix             TEXT NOT NULL,          -- first 9 characters of the key
 *     key_last4              TEXT NOT NULL,
 *     key_emailed_at         TIMESTAMPTZ,
 *     created_at / updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 *     cancelled_at           TIMESTAMPTZ
 *   )
 *
 * Unlike the MCP store, the key itself is never stored: only its hash, so a
 * database read does not hand out a working entitlement. A key is shown once,
 * in the e-mail. The caller injects the tagged-template `sql` (Neon or pg), so
 * the tests run it against a real PostgreSQL. No state lives in this process.
 */

const crypto = require('crypto');
const {
  NO_SLOP_KEY_PREFIX,
  NO_SLOP_KEY_LENGTH,
  NO_SLOP_OWNER_HOSTS,
} = require('./no-slop-gate-product');
const { normalizeRepoUrl } = require('./continuous-subscription-store');

const VALID_STATUSES = new Set(['active', 'past_due', 'canceled']);
const KEY_PATTERN = new RegExp(`^${NO_SLOP_KEY_PREFIX}[0-9a-f]{${NO_SLOP_KEY_LENGTH - NO_SLOP_KEY_PREFIX.length}}$`);
const OWNER_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}$/;

function requireSql(sql) {
  if (!sql || typeof sql !== 'function') throw new Error('sql is required');
}

/** gtns_ + 64 random hex characters (69 in all): the same random part as gtmcp_. */
function generateApiKey() {
  return `${NO_SLOP_KEY_PREFIX}${crypto.randomBytes(32).toString('hex')}`;
}

/** True only for a well-formed gtns_ key, so a lookup never hashes arbitrary input. */
function isNoSlopKey(key) {
  return typeof key === 'string' && KEY_PATTERN.test(key);
}

/** The only form a key takes in the database. */
function hashApiKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}

/** What may be shown about a key afterwards: gtns_ab12...wxyz. */
function keyDisplay(key) {
  return { prefix: key.slice(0, NO_SLOP_KEY_PREFIX.length + 4), last4: key.slice(-4) };
}

/**
 * The org a subscription covers, as 'host/owner' (lowercase), from a repo URL,
 * 'host/owner' or a bare owner (taken to be on github.com). null when invalid.
 */
function normalizeOwnerScope(input) {
  if (typeof input !== 'string' || !input.trim()) return null;
  const raw = input.trim();
  const asUrl = normalizeRepoUrl(raw);
  const parts = (asUrl || raw.toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '')).split('/');
  const [host, owner] = parts.length === 1 ? ['github.com', parts[0]] : parts;
  if (!NO_SLOP_OWNER_HOSTS.includes(host)) return null;
  if (!owner || !OWNER_PATTERN.test(owner)) return null;
  return `${host}/${owner}`;
}

async function ensureSchema(sql) {
  requireSql(sql);
  await sql`CREATE TABLE IF NOT EXISTS no_slop_gate_subscriptions (
    id BIGSERIAL PRIMARY KEY,
    stripe_subscription_id TEXT UNIQUE NOT NULL,
    stripe_customer_id TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    owner_scope TEXT NOT NULL,
    email TEXT,
    api_key_hash TEXT UNIQUE NOT NULL,
    key_prefix TEXT NOT NULL,
    key_last4 TEXT NOT NULL,
    key_emailed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    cancelled_at TIMESTAMPTZ
  )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_no_slop_gate_owner
    ON no_slop_gate_subscriptions (owner_scope)`;
  // Complimentary estate keys (no Stripe): same rows, same verify path.
  await sql`ALTER TABLE no_slop_gate_subscriptions ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'stripe'`;
  await sql`ALTER TABLE no_slop_gate_subscriptions ADD COLUMN IF NOT EXISTS label TEXT`;
  await sql`ALTER TABLE no_slop_gate_subscriptions ADD COLUMN IF NOT EXISTS issued_by TEXT`;
}

/** Run a read; if the table is not there yet, create it once and read again. */
async function readWithSchema(sql, read) {
  try {
    return await read();
  } catch (err) {
    if (!/does not exist/i.test(err instanceof Error ? err.message : String(err))) throw err;
    await ensureSchema(sql);
    return read();
  }
}

/**
 * Create the subscription, or return the existing one (Stripe retries the same
 * event). The first key is kept once it has been e-mailed: a retry after
 * delivery never rotates it. Before delivery (the e-mail failed, Stripe is
 * retrying) the new key replaces the undelivered one. The caller sends the
 * e-mail only when `keyIsCurrent` is true and `keyEmailedAt` is null.
 */
async function upsertSubscription(sql, opts) {
  const { stripeSubscriptionId, stripeCustomerId, ownerScope, email, apiKey, status } = opts || {};
  requireSql(sql);
  if (!stripeSubscriptionId) throw new Error('stripeSubscriptionId is required');
  if (!isNoSlopKey(apiKey)) throw new Error('apiKey must be a gtns_ key');
  const scope = normalizeOwnerScope(ownerScope);
  if (!scope) throw new Error('a valid owner is required');
  const safeStatus = VALID_STATUSES.has(status) ? status : 'active';
  const hash = hashApiKey(apiKey);
  const { prefix, last4 } = keyDisplay(apiKey);
  await ensureSchema(sql);
  const rows = await sql`INSERT INTO no_slop_gate_subscriptions
      (stripe_subscription_id, stripe_customer_id, status, owner_scope, email, api_key_hash, key_prefix, key_last4)
    VALUES (${stripeSubscriptionId}, ${stripeCustomerId || null}, ${safeStatus}, ${scope}, ${email || null}, ${hash}, ${prefix}, ${last4})
    ON CONFLICT (stripe_subscription_id) DO UPDATE SET
      stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, no_slop_gate_subscriptions.stripe_customer_id),
      email              = COALESCE(EXCLUDED.email, no_slop_gate_subscriptions.email),
      api_key_hash = CASE WHEN no_slop_gate_subscriptions.key_emailed_at IS NULL
        THEN EXCLUDED.api_key_hash ELSE no_slop_gate_subscriptions.api_key_hash END,
      key_prefix = CASE WHEN no_slop_gate_subscriptions.key_emailed_at IS NULL
        THEN EXCLUDED.key_prefix ELSE no_slop_gate_subscriptions.key_prefix END,
      key_last4 = CASE WHEN no_slop_gate_subscriptions.key_emailed_at IS NULL
        THEN EXCLUDED.key_last4 ELSE no_slop_gate_subscriptions.key_last4 END,
      updated_at         = NOW()
    RETURNING id, stripe_subscription_id, status, owner_scope, api_key_hash, key_emailed_at`;
  const row = rows && rows[0];
  if (!row) return null;
  return {
    id: row.id,
    stripeSubscriptionId: row.stripe_subscription_id,
    status: row.status,
    ownerScope: row.owner_scope,
    keyIsCurrent: row.api_key_hash === hash,
    keyEmailedAt: row.key_emailed_at || null,
  };
}

/** Record that the key e-mail was accepted by the mail provider. */
async function markKeyEmailed(sql, stripeSubscriptionId) {
  requireSql(sql);
  if (!stripeSubscriptionId) throw new Error('stripeSubscriptionId is required');
  const rows = await sql`UPDATE no_slop_gate_subscriptions
    SET key_emailed_at = NOW(), updated_at = NOW()
    WHERE stripe_subscription_id = ${stripeSubscriptionId}
    RETURNING id`;
  return Boolean(rows && rows[0]);
}

/**
 * The active subscription a key belongs to, or null. null covers an unknown
 * key, a malformed one, a canceled subscription and a past-due one alike: the
 * verify endpoint answers all of them 401, and none is told apart from another.
 */
async function findActiveByKey(sql, apiKey) {
  requireSql(sql);
  if (!isNoSlopKey(apiKey)) return null;
  const hash = hashApiKey(apiKey);
  const rows = await readWithSchema(sql, () => sql`SELECT stripe_subscription_id, owner_scope, status, email
    FROM no_slop_gate_subscriptions
    WHERE api_key_hash = ${hash} AND status = 'active' AND cancelled_at IS NULL
    LIMIT 1`);
  const row = rows && rows[0];
  if (!row) return null;
  return { stripeSubscriptionId: row.stripe_subscription_id, ownerScope: row.owner_scope, status: row.status, email: row.email || null };
}

/**
 * Org-flat lookup: the active subscription covering a repo or owner. One
 * subscription covers every repo under the same host/owner.
 */
async function findActiveByOwner(sql, repoOrOwner) {
  requireSql(sql);
  const scope = normalizeOwnerScope(repoOrOwner);
  if (!scope) return null;
  const rows = await readWithSchema(sql, () => sql`SELECT stripe_subscription_id, owner_scope, email
    FROM no_slop_gate_subscriptions
    WHERE owner_scope = ${scope} AND status = 'active' AND cancelled_at IS NULL
    ORDER BY updated_at DESC
    LIMIT 1`);
  const row = rows && rows[0];
  return row ? { stripeSubscriptionId: row.stripe_subscription_id, ownerScope: row.owner_scope, email: row.email || null } : null;
}

/**
 * Sync the status from Stripe's subscription lifecycle events. 'canceled' is
 * terminal: it revokes the key (cancelled_at is set and no later event can
 * revive it, so a late 'active' delivered out of order changes nothing).
 */
async function setSubscriptionStatus(sql, stripeSubscriptionId, status) {
  requireSql(sql);
  if (!stripeSubscriptionId) throw new Error('stripeSubscriptionId is required');
  if (!VALID_STATUSES.has(status)) throw new Error(`invalid status: ${status}`);
  await ensureSchema(sql);
  const rows = status === 'canceled'
    ? await sql`UPDATE no_slop_gate_subscriptions
        SET status = 'canceled', cancelled_at = COALESCE(cancelled_at, NOW()), updated_at = NOW()
        WHERE stripe_subscription_id = ${stripeSubscriptionId}
        RETURNING id, stripe_subscription_id, status`
    : await sql`UPDATE no_slop_gate_subscriptions
        SET status = ${status}, updated_at = NOW()
        WHERE stripe_subscription_id = ${stripeSubscriptionId} AND cancelled_at IS NULL
        RETURNING id, stripe_subscription_id, status`;
  return rows && rows[0] ? rows[0] : null;
}

/** What /dashboard and the billing portal may show about the org's key: status, prefix, last four, the Stripe customer. Never the key. */
async function describeByEmail(sql, email) {
  requireSql(sql);
  if (typeof email !== 'string' || !email.trim()) return [];
  const normalized = email.trim().toLowerCase();
  const rows = await readWithSchema(sql, () => sql`SELECT stripe_subscription_id, stripe_customer_id, owner_scope, status, key_prefix, key_last4, cancelled_at
    FROM no_slop_gate_subscriptions
    WHERE LOWER(email) = ${normalized}
    ORDER BY updated_at DESC`);
  return (rows || []).map((r) => ({
    stripeSubscriptionId: r.stripe_subscription_id,
    stripeCustomerId: r.stripe_customer_id || null,
    ownerScope: r.owner_scope,
    status: r.status,
    keyHint: `${r.key_prefix}...${r.key_last4}`,
    cancelledAt: r.cancelled_at || null,
  }));
}

const COMPLIMENTARY = 'complimentary';

/**
 * Issue a complimentary key for an estate product (no Stripe). The row is an
 * ordinary active subscription row with source 'complimentary' and a synthetic
 * `complimentary:<uuid>` id, so findActiveByKey (and so /api/v1/license/verify)
 * treats it exactly like a paid key. Returns the plaintext ONCE; only its hash
 * is stored.
 */
async function issueComplimentary(sql, opts) {
  const { org, label, issuedBy } = opts || {};
  requireSql(sql);
  const scope = normalizeOwnerScope(org);
  if (!scope) throw new Error('a valid org is required');
  const cleanLabel = String(label || '').trim().slice(0, 100);
  if (!cleanLabel) throw new Error('a label is required');
  const apiKey = generateApiKey();
  const { prefix, last4 } = keyDisplay(apiKey);
  const id = `${COMPLIMENTARY}:${crypto.randomUUID()}`;
  await ensureSchema(sql);
  await sql`INSERT INTO no_slop_gate_subscriptions
      (stripe_subscription_id, status, owner_scope, api_key_hash, key_prefix, key_last4, source, label, issued_by)
    VALUES (${id}, 'active', ${scope}, ${hashApiKey(apiKey)}, ${prefix}, ${last4}, ${COMPLIMENTARY}, ${cleanLabel}, ${String(issuedBy || 'admin').slice(0, 64)})`;
  return { id, apiKey, ownerScope: scope, label: cleanLabel, keyHint: `${prefix}...${last4}` };
}

/** Complimentary keys, newest first. Masked: never the key or its hash. */
async function listComplimentary(sql) {
  requireSql(sql);
  const rows = await readWithSchema(sql, () => sql`SELECT stripe_subscription_id, owner_scope, status, label, issued_by, key_prefix, key_last4, created_at, cancelled_at
    FROM no_slop_gate_subscriptions
    WHERE source = ${COMPLIMENTARY}
    ORDER BY created_at DESC
    LIMIT 200`);
  return (rows || []).map((r) => ({
    id: r.stripe_subscription_id,
    org: r.owner_scope,
    label: r.label || '',
    issuedBy: r.issued_by || null,
    source: COMPLIMENTARY,
    status: r.cancelled_at ? 'revoked' : r.status,
    keyHint: `${r.key_prefix}...${r.key_last4}`,
    createdAt: r.created_at,
  }));
}

/** Revoke a complimentary key (terminal, like a cancelled subscription). false when there is no such complimentary key. */
async function revokeComplimentary(sql, id) {
  requireSql(sql);
  if (typeof id !== 'string' || !id.startsWith(`${COMPLIMENTARY}:`)) return false;
  await ensureSchema(sql);
  const rows = await sql`UPDATE no_slop_gate_subscriptions
    SET status = 'canceled', cancelled_at = COALESCE(cancelled_at, NOW()), updated_at = NOW()
    WHERE stripe_subscription_id = ${id} AND source = ${COMPLIMENTARY}
    RETURNING id`;
  return Boolean(rows && rows[0]);
}

module.exports = {
  issueComplimentary,
  listComplimentary,
  revokeComplimentary,
  generateApiKey,
  isNoSlopKey,
  hashApiKey,
  keyDisplay,
  normalizeOwnerScope,
  ensureSchema,
  upsertSubscription,
  markKeyEmailed,
  findActiveByKey,
  findActiveByOwner,
  setSubscriptionStatus,
  describeByEmail,
};
