-- 0013 dead_repo_guard (audit 2026-11-30 A10): webhooks keep arriving from frozen or renamed repositories whose scans can
-- only fail "Cannot access repository". One row per (host, repository): the run of consecutive not-found / no-access
-- failures, why the last one failed, and, once the run reaches the threshold (lib/dead-repo-guard.js), when webhook
-- scans for that repository were suppressed. A successful scan, or a webhook carrying a different App installation
-- (a reinstall), clears the row (cleared_at / cleared_reason keep the history). Additive: nothing reads it until the new build runs.
--#
CREATE TABLE IF NOT EXISTS dead_repo_guard (
  host              TEXT        NOT NULL,
  repo_lower        TEXT        NOT NULL,
  repository        TEXT        NOT NULL,
  consecutive       INTEGER     NOT NULL DEFAULT 0,
  last_error        TEXT,
  installation_id   BIGINT,
  first_failure_at  TIMESTAMPTZ,
  last_failure_at   TIMESTAMPTZ,
  suppressed_at     TIMESTAMPTZ,
  last_job_id       BIGINT,
  suppressed_events INTEGER     NOT NULL DEFAULT 0,
  cleared_at        TIMESTAMPTZ,
  cleared_reason    TEXT,
  PRIMARY KEY (host, repo_lower)
)
