-- 0011 mcp_key_hash: hosted MCP keys (gtmcp_) stop being stored as issued (Craig 2026-11-02 zero-trust: a database read must
-- not hand an attacker every customer's working key). api_key_hash is the SHA-256 hex digest of the key (the same digest
-- website/app/lib/credential-hash.js computes), api_key_prefix its first 10 characters for display and support, and
-- key_emailed_at records that the key reached the customer (an unemailed key may still be replaced by a webhook retry, a
-- delivered one never is). Existing rows are backfilled from api_key in SQL with the built-in sha256 (PostgreSQL 11+, no
-- pgcrypto needed) and count as delivered. api_key becomes nullable: new rows never carry it. Additive and expand-only:
-- the deploy migrates BEFORE it restarts, so the build still serving runs against this schema. That build inserts rows with
-- api_key only; a BEFORE INSERT OR UPDATE trigger gives such a row its hash, prefix and a delivered mark (the old build
-- e-mails the key synchronously on insert), so the new build's hash lookup finds the key the customer was just sent and a
-- webhook retry cannot rotate it. A new-build row supplies its hash and is untouched. api_key stays populated for existing
-- rows. A rollback to the old build verifies keys issued before this change, but NOT keys issued by the new build (their
-- api_key is NULL): after new-build sign-ups, a rollback needs those keys rotated (/api/admin/mcp-keys). A follow-up
-- migration nulls api_key and drops the trigger (docs/ops/mcp-key-hash-rollout.md); it is not part of this file.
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
--#
CREATE OR REPLACE FUNCTION mcp_subscriptions_fill_key_hash() RETURNS trigger AS $fn$
BEGIN
  IF NEW.api_key_hash IS NULL AND NEW.api_key IS NOT NULL THEN
    NEW.api_key_hash := encode(sha256(convert_to(NEW.api_key, 'UTF8')), 'hex');
    NEW.api_key_prefix := COALESCE(NEW.api_key_prefix, left(NEW.api_key, 10));
    NEW.key_emailed_at := COALESCE(NEW.key_emailed_at, NOW());
  END IF;
  RETURN NEW;
END
$fn$ LANGUAGE plpgsql
--#
DROP TRIGGER IF EXISTS mcp_subscriptions_fill_key_hash ON mcp_subscriptions
--#
CREATE TRIGGER mcp_subscriptions_fill_key_hash BEFORE INSERT OR UPDATE ON mcp_subscriptions
  FOR EACH ROW EXECUTE FUNCTION mcp_subscriptions_fill_key_hash()
