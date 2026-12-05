-- 0012 usage_events scan cost metering (GT-S.21, ADR-015 section 4).
-- Adds per-scan resource and AI cost columns to usage_events: CPU-seconds,
-- wall time (milliseconds), bytes read, and AI spend in USD. Columns are
-- nullable so legacy and non-scan rows remain untouched and cost-by-tier
-- queries aggregate only metered scans. Additive only; zero table rewrite.
--#
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS cpu_seconds DOUBLE PRECISION
--#
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS wall_ms DOUBLE PRECISION
--#
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS bytes_read BIGINT
--#
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS ai_cost_usd DOUBLE PRECISION
--#
CREATE INDEX IF NOT EXISTS idx_usage_events_scan_cost_tier_time ON usage_events (tier, occurred_at DESC) WHERE cpu_seconds IS NOT NULL OR wall_ms IS NOT NULL OR bytes_read IS NOT NULL OR ai_cost_usd IS NOT NULL
