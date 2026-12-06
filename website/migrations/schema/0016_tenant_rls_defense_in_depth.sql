-- 0016 tenant RLS defense-in-depth (GT-F.124, GT-S.20, ADR-015 section 4).
-- Enables ENABLE + FORCE ROW LEVEL SECURITY and transaction-scoped tenant isolation
-- policies across all eight canonical tenant-owned tables (src/core/db-rls-verifier.js):
--   scans, scan_queue, scan_history, api_keys, watches, usage_events,
--   fix_recipes, live_scan_consents.
--
-- Rollout safety (zero-downtime migrate-before-restart):
--   1. Whenever a transaction sets `app.tenant_id` via `SET LOCAL` / `set_config(..., true)`,
--      policies enforce strict tenant equality on reads (USING) and writes (WITH CHECK),
--      even if an application query omits its WHERE clause.
--   2. Setting `app.rls_enforce = 'strict'` (per role or transaction) fails closed when
--      `app.tenant_id` is unset or empty, returning zero rows and rejecting unscoped writes.
--   3. During staged rollout before every legacy store sets `app.tenant_id`, unscoped
--      sessions without `app.rls_enforce = 'strict'` remain compatible.
-- Additive only; idempotent; zero table rewrite.
--#
CREATE TABLE IF NOT EXISTS live_scan_consents (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  target_host TEXT NOT NULL,
  granted_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
)
--#
CREATE INDEX IF NOT EXISTS idx_live_scan_consents_tenant ON live_scan_consents (tenant_id, target_host)
--#
ALTER TABLE scan_queue ADD COLUMN IF NOT EXISTS tenant_id TEXT
--#
ALTER TABLE scan_history ADD COLUMN IF NOT EXISTS tenant_id TEXT
--#
ALTER TABLE fix_recipes ADD COLUMN IF NOT EXISTS tenant_id TEXT
--#
ALTER TABLE public.scans ENABLE ROW LEVEL SECURITY
--#
ALTER TABLE public.scans FORCE ROW LEVEL SECURITY
--#
DROP POLICY IF EXISTS scans_tenant_isolation ON public.scans
--#
CREATE POLICY scans_tenant_isolation ON public.scans FOR ALL
  USING (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(customer_email, '')) = lower(current_setting('app.tenant_id', true)))
  )
  WITH CHECK (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(customer_email, '')) = lower(current_setting('app.tenant_id', true)))
  )
--#
ALTER TABLE public.scan_queue ENABLE ROW LEVEL SECURITY
--#
ALTER TABLE public.scan_queue FORCE ROW LEVEL SECURITY
--#
DROP POLICY IF EXISTS scan_queue_tenant_isolation ON public.scan_queue
--#
CREATE POLICY scan_queue_tenant_isolation ON public.scan_queue FOR ALL
  USING (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(nullif(tenant_id, ''), nullif(split_part(repository, '/', 1), ''), '')) = lower(current_setting('app.tenant_id', true)))
  )
  WITH CHECK (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(nullif(tenant_id, ''), nullif(split_part(repository, '/', 1), ''), '')) = lower(current_setting('app.tenant_id', true)))
  )
--#
ALTER TABLE public.scan_history ENABLE ROW LEVEL SECURITY
--#
ALTER TABLE public.scan_history FORCE ROW LEVEL SECURITY
--#
DROP POLICY IF EXISTS scan_history_tenant_isolation ON public.scan_history
--#
CREATE POLICY scan_history_tenant_isolation ON public.scan_history FOR ALL
  USING (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(tenant_id, '')) = lower(current_setting('app.tenant_id', true)))
  )
  WITH CHECK (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(tenant_id, '')) = lower(current_setting('app.tenant_id', true)))
  )
--#
ALTER TABLE public.api_keys ENABLE ROW LEVEL SECURITY
--#
ALTER TABLE public.api_keys FORCE ROW LEVEL SECURITY
--#
DROP POLICY IF EXISTS api_keys_tenant_isolation ON public.api_keys
--#
CREATE POLICY api_keys_tenant_isolation ON public.api_keys FOR ALL
  USING (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(customer_email, '')) = lower(current_setting('app.tenant_id', true)))
  )
  WITH CHECK (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(customer_email, '')) = lower(current_setting('app.tenant_id', true)))
  )
--#
ALTER TABLE public.watches ENABLE ROW LEVEL SECURITY
--#
ALTER TABLE public.watches FORCE ROW LEVEL SECURITY
--#
DROP POLICY IF EXISTS watches_tenant_isolation ON public.watches
--#
CREATE POLICY watches_tenant_isolation ON public.watches FOR ALL
  USING (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(owner_login, '')) = lower(current_setting('app.tenant_id', true)))
  )
  WITH CHECK (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(owner_login, '')) = lower(current_setting('app.tenant_id', true)))
  )
--#
ALTER TABLE public.usage_events ENABLE ROW LEVEL SECURITY
--#
ALTER TABLE public.usage_events FORCE ROW LEVEL SECURITY
--#
DROP POLICY IF EXISTS usage_events_tenant_isolation ON public.usage_events
--#
CREATE POLICY usage_events_tenant_isolation ON public.usage_events FOR ALL
  USING (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(account_key, '')) = lower(current_setting('app.tenant_id', true)))
  )
  WITH CHECK (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(account_key, '')) = lower(current_setting('app.tenant_id', true)))
  )
--#
ALTER TABLE public.fix_recipes ENABLE ROW LEVEL SECURITY
--#
ALTER TABLE public.fix_recipes FORCE ROW LEVEL SECURITY
--#
DROP POLICY IF EXISTS fix_recipes_tenant_isolation ON public.fix_recipes
--#
CREATE POLICY fix_recipes_tenant_isolation ON public.fix_recipes FOR ALL
  USING (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(tenant_id, '')) = lower(current_setting('app.tenant_id', true)))
  )
  WITH CHECK (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(tenant_id, '')) = lower(current_setting('app.tenant_id', true)))
  )
--#
ALTER TABLE public.live_scan_consents ENABLE ROW LEVEL SECURITY
--#
ALTER TABLE public.live_scan_consents FORCE ROW LEVEL SECURITY
--#
DROP POLICY IF EXISTS live_scan_consents_tenant_isolation ON public.live_scan_consents
--#
CREATE POLICY live_scan_consents_tenant_isolation ON public.live_scan_consents FOR ALL
  USING (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(tenant_id, '')) = lower(current_setting('app.tenant_id', true)))
  )
  WITH CHECK (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(tenant_id, '')) = lower(current_setting('app.tenant_id', true)))
  )
