-- Mission Control S0 (ADR-008 2.3, ADR-004 3.1): one row per finding identity.
-- `fingerprint` is the ADR-004 cross-scanner key and the unique key.
CREATE TABLE IF NOT EXISTS estate_findings (
  fingerprint     TEXT PRIMARY KEY,
  platform        TEXT        NOT NULL,
  repo            TEXT        NOT NULL,
  sha             TEXT,
  rule_id         TEXT        NOT NULL,
  file            TEXT,
  line            INTEGER,
  severity        TEXT        NOT NULL DEFAULT 'warning',
  state           TEXT        NOT NULL DEFAULT 'open'
                  CHECK (state IN ('open', 'disputed', 'fixed', 'not_reproduced')),
  first_seen      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  issue_url       TEXT,
  dispute_reason  TEXT,
  last_run_id     BIGINT
);
CREATE INDEX IF NOT EXISTS estate_findings_repo_state_idx ON estate_findings (platform, repo, state, last_seen DESC);
CREATE INDEX IF NOT EXISTS estate_findings_rule_idx ON estate_findings (rule_id);
