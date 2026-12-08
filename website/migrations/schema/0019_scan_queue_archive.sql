-- 0019 scan_queue_archive and autovacuum tuning (GT-F.121 / Research A3).
-- Creates the hot-row archival table scan_queue_archive mirroring scan_queue
-- defaults and constraints, adds archived_at and lookup/dedup indexes, applies
-- identical FORCE RLS tenant isolation to migration 0016's scan_queue policy,
-- and tunes scan_queue autovacuum scale factors (0.05 vacuum / 0.02 analyze).
-- Additive and idempotent; plain CREATE INDEX because the runner wraps each
-- migration file in a transaction (CONCURRENTLY disallowed).
--#
CREATE TABLE IF NOT EXISTS scan_queue_archive (LIKE public.scan_queue INCLUDING DEFAULTS INCLUDING CONSTRAINTS)
--#
ALTER TABLE public.scan_queue_archive ALTER COLUMN id DROP DEFAULT
--#
ALTER TABLE public.scan_queue_archive ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
--#
CREATE UNIQUE INDEX IF NOT EXISTS idx_scan_queue_archive_id ON scan_queue_archive (id)
--#
CREATE INDEX IF NOT EXISTS idx_scan_queue_archive_completed_at ON scan_queue_archive (completed_at DESC, id DESC)
--#
ALTER TABLE public.scan_queue_archive ENABLE ROW LEVEL SECURITY
--#
ALTER TABLE public.scan_queue_archive FORCE ROW LEVEL SECURITY
--#
DROP POLICY IF EXISTS scan_queue_archive_tenant_isolation ON public.scan_queue_archive
--#
CREATE POLICY scan_queue_archive_tenant_isolation ON public.scan_queue_archive FOR ALL
  USING (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(nullif(tenant_id, ''), nullif(split_part(repository, '/', 1), ''), '')) = lower(current_setting('app.tenant_id', true)))
  )
  WITH CHECK (
    (coalesce(current_setting('app.rls_enforce', true), '') <> 'strict' AND nullif(current_setting('app.tenant_id', true), '') IS NULL)
    OR (nullif(current_setting('app.tenant_id', true), '') IS NOT NULL AND lower(coalesce(nullif(tenant_id, ''), nullif(split_part(repository, '/', 1), ''), '')) = lower(current_setting('app.tenant_id', true)))
  )
--#
ALTER TABLE public.scan_queue SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.02)
