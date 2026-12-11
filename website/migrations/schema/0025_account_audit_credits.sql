-- 0025 account_audit_credits (GT-C.8): one row per paid one-time audit in a cart (account, sku, purchase).
-- A credit is spent by one conditional UPDATE (spent_at IS NULL) scoped by account_scope, so it cannot be
-- spent twice or by another account. Rows are kept. Numbered 0025: the next contiguous version after 0024_account_entitlements.sql.
--#
CREATE TABLE IF NOT EXISTS account_audit_credits (
  id BIGSERIAL PRIMARY KEY,
  account_scope TEXT NOT NULL,
  sku TEXT NOT NULL,
  stripe_session_id TEXT NOT NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  spent_at TIMESTAMPTZ,
  spent_queue_event_id TEXT,
  UNIQUE (account_scope, sku, stripe_session_id)
)
--#
CREATE INDEX IF NOT EXISTS idx_account_audit_credits_scope ON account_audit_credits (account_scope, sku, spent_at)
