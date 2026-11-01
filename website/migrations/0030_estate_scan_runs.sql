-- Mission Control S0 (ADR-008 2.3): one row per estate / fleet scan run.
-- Idempotent and additive.
CREATE TABLE IF NOT EXISTS estate_scan_runs (
  id              BIGSERIAL PRIMARY KEY,
  source          TEXT        NOT NULL,                 -- fleet | crawl | mutual
  platform        TEXT        NOT NULL,
  repo            TEXT        NOT NULL,
  sha             TEXT,
  state           TEXT        NOT NULL,                 -- ok | partial | not_checked
  complete        BOOLEAN     NOT NULL DEFAULT FALSE,   -- only a complete run may clear findings
  findings_total  INTEGER     NOT NULL DEFAULT 0,
  modules_run     INTEGER,
  duration_ms     INTEGER,
  detail          JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS estate_scan_runs_repo_idx ON estate_scan_runs (platform, repo, created_at DESC);
CREATE INDEX IF NOT EXISTS estate_scan_runs_created_idx ON estate_scan_runs (created_at DESC);
