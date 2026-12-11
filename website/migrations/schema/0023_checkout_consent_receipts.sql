-- 0023 checkout_consent_receipts (GT-C.7): the logged clickwrap consent that must exist before a Checkout Session is created.
-- Numbered 0023 on purpose: open PRs #11834 (0021) and #11845 (0022) hold the two numbers before it; the runner needs a gapless ledger, so this applies only after both land (until then the store reports not_checked and checkout fails closed).
--#
CREATE TABLE IF NOT EXISTS checkout_consent_receipts (
  receipt_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  tier TEXT NOT NULL,
  terms_version TEXT NOT NULL,
  terms_accepted BOOLEAN NOT NULL,
  business_in_trade TEXT NOT NULL,
  immediate_delivery_waiver BOOLEAN NOT NULL,
  ip_hash TEXT,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  consumed_at TIMESTAMPTZ,
  stripe_session_id TEXT,
  CONSTRAINT checkout_consent_receipts_terms_chk CHECK (terms_accepted IS TRUE),
  CONSTRAINT checkout_consent_receipts_waiver_chk CHECK (immediate_delivery_waiver IS TRUE),
  CONSTRAINT checkout_consent_receipts_trade_chk CHECK (business_in_trade IN ('business', 'consumer'))
)
--#
CREATE INDEX IF NOT EXISTS idx_checkout_consent_receipts_tenant ON checkout_consent_receipts (tenant_id, created_at)
--#
ALTER TABLE public.checkout_consent_receipts ENABLE ROW LEVEL SECURITY
--#
ALTER TABLE public.checkout_consent_receipts FORCE ROW LEVEL SECURITY
--#
DROP POLICY IF EXISTS checkout_consent_receipts_tenant_isolation ON public.checkout_consent_receipts
--#
CREATE POLICY checkout_consent_receipts_tenant_isolation ON public.checkout_consent_receipts FOR ALL
  USING (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(tenant_id, '')) = lower(current_setting('app.tenant_id', true)))
  )
  WITH CHECK (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(tenant_id, '')) = lower(current_setting('app.tenant_id', true)))
  )
