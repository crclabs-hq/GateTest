-- Mission Control S0 (ADR-008 2.3): per-module duration and finding counts,
-- one row per (scan_id, module). p50/p99 are computed in SQL on read.
CREATE TABLE IF NOT EXISTS module_stats (
  scan_id      TEXT        NOT NULL,
  module       TEXT        NOT NULL,
  duration_ms  INTEGER     NOT NULL,
  findings     INTEGER     NOT NULL DEFAULT 0,
  errors       INTEGER     NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (scan_id, module)
);
CREATE INDEX IF NOT EXISTS module_stats_module_created_idx ON module_stats (module, created_at);
