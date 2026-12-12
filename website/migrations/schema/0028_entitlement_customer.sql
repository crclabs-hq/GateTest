-- 0028 account_entitlements.stripe_customer_id (GT-C.12): Stripe customer id for recurring pack
-- subscriptions, so self-serve cancel (/api/account/cancel) can open the billing portal.
--#
ALTER TABLE account_entitlements ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT
