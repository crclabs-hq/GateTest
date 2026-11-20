-- 0006 scan_finding_ids (ADR-025 stage 1): one row per finding the Merjax callback listed, so a label
-- a host sends later is accepted only for an id we stored for that tenant, host and repository.
-- tenant is the repository owner (lowercase). trusted: the scan honoured committed markers (sets the
-- label weight in a later stage). Retention 120 days, pruned by scan-finding-ids-store.js.
-- Additive only: one new table and its indexes, nothing existing is touched.
--#
CREATE TABLE IF NOT EXISTS scan_finding_ids (
  finding_id TEXT PRIMARY KEY,
  scan_id    TEXT,
  event_id   TEXT,
  tenant     TEXT NOT NULL,
  host       TEXT NOT NULL,
  repository TEXT NOT NULL,
  sha        TEXT NOT NULL,
  pr_number  INTEGER,
  rule       TEXT NOT NULL,
  module     TEXT NOT NULL,
  file       TEXT NOT NULL,
  line       INTEGER,
  severity   TEXT NOT NULL,
  trusted    BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
--#
CREATE INDEX IF NOT EXISTS scan_finding_ids_tenant_repo_pr_idx ON scan_finding_ids (tenant, repository, pr_number)
--#
CREATE INDEX IF NOT EXISTS scan_finding_ids_created_idx ON scan_finding_ids (created_at)
