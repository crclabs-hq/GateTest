-- 0028 account_entitlements.stripe_customer_id + customer_email (GT-C.12): Stripe customer id and
-- verified checkout e-mail for recurring pack subscriptions, so self-serve cancel (/api/account/cancel)
-- can open the billing portal strictly by verified e-mail (never by spoofable login).
--#
ALTER TABLE account_entitlements ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT
--#
ALTER TABLE account_entitlements ADD COLUMN IF NOT EXISTS customer_email TEXT
--#
CREATE INDEX IF NOT EXISTS idx_account_entitlements_email ON account_entitlements (LOWER(customer_email)) WHERE status = 'active' AND stripe_subscription_id IS NOT NULL
