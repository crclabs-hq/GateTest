-- 0024 account_entitlements (GT-C.6): one row per (account, pack, purchase). Every read and write
-- is scoped by account_scope; a cancellation revokes by Stripe subscription id (rows are kept).
-- Numbered 0024 because 0021 (#11834), 0022 (#11845) and 0023 (#11880) are taken by open PRs.
--#
CREATE TABLE IF NOT EXISTS account_entitlements (
  id BIGSERIAL PRIMARY KEY,
  account_scope TEXT NOT NULL,
  pack_id TEXT NOT NULL,
  source_sku TEXT NOT NULL,
  stripe_session_id TEXT NOT NULL,
  stripe_subscription_id TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  licence JSONB,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  UNIQUE (account_scope, pack_id, stripe_session_id)
)
--#
CREATE INDEX IF NOT EXISTS idx_account_entitlements_scope ON account_entitlements (account_scope, status)
--#
CREATE INDEX IF NOT EXISTS idx_account_entitlements_sub ON account_entitlements (stripe_subscription_id)
