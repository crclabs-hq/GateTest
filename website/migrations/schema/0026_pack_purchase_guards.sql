-- 0026 pack purchase guards (GT-C.8). account_addon_attempts: the add-on Idempotency-Key generation, bumped only after
-- a definite Stripe failure so a declined card is not replayed for 24 h. account_checkout_claims: one open pack checkout
-- per (account, pack) until its session expires, so two tabs cannot create two sessions.
--#
CREATE TABLE IF NOT EXISTS account_addon_attempts (
  account_scope TEXT NOT NULL,
  sku TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  generation INT NOT NULL DEFAULT 0,
  PRIMARY KEY (account_scope, sku, subscription_id)
)
--#
CREATE TABLE IF NOT EXISTS account_checkout_claims (
  account_scope TEXT NOT NULL,
  pack_id TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (account_scope, pack_id)
)
