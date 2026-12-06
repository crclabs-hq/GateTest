-- 0015 usage_events compute metering per scan (GT-4.6, R4).
-- Adds nullable per-scan wall-clock duration, assigned compute size tier,
-- and derived compute units (wall clock seconds * size tier weight).
-- Legacy and unmetered rows stay NULL (unmeasured) rather than faking zero.
-- Additive only; zero table rewrite.
--#
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS duration_ms INTEGER
--#
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS assigned_size TEXT
--#
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS compute_units DOUBLE PRECISION
--#
CREATE INDEX IF NOT EXISTS idx_usage_events_compute_account_time ON usage_events (account_key, occurred_at DESC) WHERE compute_units IS NOT NULL
