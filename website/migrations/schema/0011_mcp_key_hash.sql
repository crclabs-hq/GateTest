-- 0011 mcp_key_hash: hosted MCP keys (gtmcp_) stop being stored as issued (Craig 2026-11-02 zero-trust: a database read must
-- not hand an attacker every customer's working key). api_key_hash is the SHA-256 hex digest of the key (the same digest
-- website/app/lib/credential-hash.js computes), api_key_prefix its first 10 characters for display and support, and
-- key_emailed_at records that the key reached the customer (an unemailed key may still be replaced by a webhook retry, a
-- delivered one never is). Existing rows are backfilled from api_key in SQL with the built-in sha256 (PostgreSQL 11+, no
-- pgcrypto needed) and count as delivered. api_key becomes nullable: new rows never carry it. Additive and expand-only:
-- the deploy migrates BEFORE it restarts, so the build still serving runs against this schema, and api_key stays
-- populated for existing rows so that build (and a rollback to it) keeps verifying every key issued before this change.
-- A follow-up migration nulls api_key once this code has served; it is not part of this file.
--#
ALTER TABLE mcp_subscriptions ADD COLUMN IF NOT EXISTS api_key_hash TEXT
--#
ALTER TABLE mcp_subscriptions ADD COLUMN IF NOT EXISTS api_key_prefix TEXT
--#
ALTER TABLE mcp_subscriptions ADD COLUMN IF NOT EXISTS key_emailed_at TIMESTAMPTZ
--#
UPDATE mcp_subscriptions
  SET api_key_hash = encode(sha256(convert_to(api_key, 'UTF8')), 'hex'),
      api_key_prefix = left(api_key, 10),
      key_emailed_at = COALESCE(key_emailed_at, created_at)
  WHERE api_key IS NOT NULL AND api_key_hash IS NULL
--#
ALTER TABLE mcp_subscriptions ALTER COLUMN api_key DROP NOT NULL
--#
CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_subs_api_key_hash ON mcp_subscriptions (api_key_hash)
