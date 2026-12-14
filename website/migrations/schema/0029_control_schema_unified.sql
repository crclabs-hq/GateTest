-- 0029 control_schema_unified (GT-4.3): Unify Mission Control & Community Monitor schema into
-- website/migrations/schema/ under the single canonical schema_migrations ledger
-- (ADR-003 stage 4 / ADR-008 / ADR-015 / ADR-038 stage 1).
-- Every statement is idempotent (CREATE TABLE/INDEX IF NOT EXISTS, CREATE OR REPLACE FUNCTION,
-- DROP TRIGGER IF EXISTS + CREATE TRIGGER) so upgrading an existing database that previously ran
-- legacy control_migrations (0001..0035) succeeds cleanly with zero data loss; control_migrations
-- is left untouched for safe rollback and audit history.
--#
CREATE TABLE IF NOT EXISTS control_audit (
  seq          BIGINT PRIMARY KEY,
  at           TEXT   NOT NULL,
  actor        TEXT   NOT NULL,
  role         TEXT   NOT NULL,
  ip           TEXT   NOT NULL,
  ua           TEXT   NOT NULL,
  action       TEXT   NOT NULL,
  input_sha256 TEXT   NOT NULL,
  before_state JSONB,
  after_state  JSONB,
  prev_hash    TEXT   NOT NULL UNIQUE,
  entry_hash   TEXT   NOT NULL UNIQUE
)
--#
CREATE OR REPLACE FUNCTION control_audit_refuse() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'control_audit is append-only: % refused', TG_OP;
END;
$$ LANGUAGE plpgsql
--#
DROP TRIGGER IF EXISTS control_audit_no_change ON control_audit
--#
CREATE TRIGGER control_audit_no_change BEFORE UPDATE OR DELETE ON control_audit
  FOR EACH ROW EXECUTE FUNCTION control_audit_refuse()
--#
CREATE TABLE IF NOT EXISTS control_sessions (
  id           TEXT PRIMARY KEY,
  login        TEXT NOT NULL,
  role         TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'owner')),
  ua_hash      TEXT NOT NULL,
  ip24         TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at   TIMESTAMPTZ NOT NULL,
  revoked_at   TIMESTAMPTZ
)
--#
CREATE INDEX IF NOT EXISTS control_sessions_login_idx ON control_sessions (login)
--#
CREATE TABLE IF NOT EXISTS control_roles (
  login      TEXT PRIMARY KEY,
  role       TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'owner')),
  granted_by TEXT NOT NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
--#
CREATE TABLE IF NOT EXISTS control_events (
  id    BIGSERIAL PRIMARY KEY,
  at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  kind  TEXT NOT NULL,
  actor TEXT NOT NULL,
  host  TEXT CHECK (host IS NULL OR host IN ('gluecron', 'github')), -- retired-ok: legacy control_events.host CHECK enum preserved for prod compatibility
  data  JSONB NOT NULL DEFAULT '{}'::jsonb
)
--#
CREATE INDEX IF NOT EXISTS control_events_at_idx ON control_events (at)
--#
CREATE TABLE IF NOT EXISTS control_heartbeats (
  source  TEXT PRIMARY KEY,
  beat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  state   TEXT NOT NULL,
  detail  JSONB NOT NULL DEFAULT '{}'::jsonb
)
--#
CREATE TABLE IF NOT EXISTS control_severity_overrides (
  module   TEXT NOT NULL,
  rule     TEXT NOT NULL DEFAULT '*',
  severity TEXT NOT NULL CHECK (severity IN ('error', 'warning', 'info')),
  reason   TEXT NOT NULL,
  set_by   TEXT NOT NULL,
  set_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (module, rule)
)
--#
CREATE TABLE IF NOT EXISTS control_tenant_controls (
  tenant          TEXT PRIMARY KEY,
  quota           INTEGER CHECK (quota IS NULL OR quota >= 0),
  rate_override   INTEGER CHECK (rate_override IS NULL OR rate_override >= 0),
  quarantined_at  TIMESTAMPTZ,
  reason          TEXT,
  updated_by      TEXT NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
--#
CREATE TABLE IF NOT EXISTS control_passkeys (
  credential_id TEXT PRIMARY KEY,
  login TEXT NOT NULL,
  public_key TEXT NOT NULL,
  counter BIGINT NOT NULL DEFAULT 0,
  transports TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ
)
--#
CREATE TABLE IF NOT EXISTS control_totp (
  login TEXT PRIMARY KEY,
  secret_ct TEXT NOT NULL,
  secret_iv TEXT NOT NULL,
  secret_tag TEXT NOT NULL,
  key_version TEXT NOT NULL,
  confirmed_at TIMESTAMPTZ,
  last_step BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
--#
CREATE TABLE IF NOT EXISTS control_recovery_codes (
  id BIGSERIAL PRIMARY KEY,
  login TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
--#
CREATE TABLE IF NOT EXISTS control_stepup_challenges (
  challenge TEXT PRIMARY KEY,
  login TEXT NOT NULL,
  kind TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ
)
--#
CREATE TABLE IF NOT EXISTS control_stepup_grants (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  action TEXT NOT NULL,
  input_sha256 TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
--#
CREATE TABLE IF NOT EXISTS control_stepup_attempts (
  id BIGSERIAL PRIMARY KEY,
  login TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
--#
CREATE TABLE IF NOT EXISTS control_stepup_lockouts (
  login TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  locked_until TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (login, ip_hash)
)
--#
CREATE TABLE IF NOT EXISTS estate_scan_runs (
  id              BIGSERIAL PRIMARY KEY,
  source          TEXT        NOT NULL,
  platform        TEXT        NOT NULL,
  repo            TEXT        NOT NULL,
  sha             TEXT,
  state           TEXT        NOT NULL,
  complete        BOOLEAN     NOT NULL DEFAULT FALSE,
  findings_total  INTEGER     NOT NULL DEFAULT 0,
  modules_run     INTEGER,
  duration_ms     INTEGER,
  detail          JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
--#
CREATE INDEX IF NOT EXISTS estate_scan_runs_repo_idx ON estate_scan_runs (platform, repo, created_at DESC)
--#
CREATE INDEX IF NOT EXISTS estate_scan_runs_created_idx ON estate_scan_runs (created_at DESC)
--#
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
)
--#
CREATE INDEX IF NOT EXISTS estate_findings_repo_state_idx ON estate_findings (platform, repo, state, last_seen DESC)
--#
CREATE INDEX IF NOT EXISTS estate_findings_rule_idx ON estate_findings (rule_id)
--#
CREATE TABLE IF NOT EXISTS module_stats (
  scan_id      TEXT        NOT NULL,
  module       TEXT        NOT NULL,
  duration_ms  INTEGER     NOT NULL,
  findings     INTEGER     NOT NULL DEFAULT 0,
  errors       INTEGER     NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (scan_id, module)
)
--#
CREATE INDEX IF NOT EXISTS module_stats_module_created_idx ON module_stats (module, created_at)
--#
CREATE TABLE IF NOT EXISTS self_scan_runs (
  id                    BIGSERIAL PRIMARY KEY,
  gate_status           TEXT        NOT NULL,
  error_count           INTEGER     NOT NULL,
  warning_count         INTEGER     NOT NULL,
  modules_passed_count  INTEGER     NOT NULL,
  modules_total_count   INTEGER     NOT NULL,
  scanned_at            TIMESTAMPTZ NOT NULL,
  commit_sha            TEXT        NOT NULL,
  received_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
--#
CREATE INDEX IF NOT EXISTS self_scan_runs_received_idx ON self_scan_runs (received_at DESC)
--#
CREATE TABLE IF NOT EXISTS control_jobs (
  id           BIGSERIAL PRIMARY KEY,
  kind         TEXT        NOT NULL,
  dedupe_key   TEXT        NOT NULL,
  actor        TEXT        NOT NULL,
  input        JSONB       NOT NULL DEFAULT '{}'::jsonb,
  state        TEXT        NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done', 'failed')),
  attempts     INTEGER     NOT NULL DEFAULT 0,
  max_attempts INTEGER     NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  worker       TEXT,
  lease_until  TIMESTAMPTZ,
  result       JSONB,
  last_error   TEXT,
  run_after    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at   TIMESTAMPTZ,
  finished_at  TIMESTAMPTZ
)
--#
CREATE UNIQUE INDEX IF NOT EXISTS control_jobs_dedupe_idx ON control_jobs (kind, dedupe_key)
--#
CREATE INDEX IF NOT EXISTS control_jobs_claim_idx ON control_jobs (run_after, id) WHERE state IN ('queued', 'running')
--#
CREATE TABLE IF NOT EXISTS community_mentions (
  id              BIGSERIAL   PRIMARY KEY,
  source          TEXT        NOT NULL,
  item_id         TEXT        NOT NULL,
  kind            TEXT        NOT NULL CHECK (kind IN ('story', 'comment')),
  url             TEXT,
  thread_id       TEXT,
  parent_id       TEXT,
  author          TEXT        NOT NULL DEFAULT 'unknown',
  title           TEXT,
  body_text       TEXT        NOT NULL DEFAULT '',
  posted_at       TIMESTAMPTZ,
  first_seen_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  points          INTEGER,
  matched_queries TEXT[]      NOT NULL DEFAULT '{}'::text[],
  purposes        TEXT[]      NOT NULL DEFAULT '{}'::text[],
  state           TEXT        NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'read', 'replied', 'ignored')),
  state_by        TEXT,
  state_at        TIMESTAMPTZ,
  replied_url     TEXT,
  UNIQUE (source, item_id)
)
--#
CREATE INDEX IF NOT EXISTS community_mentions_feed_idx ON community_mentions (state, source, posted_at DESC, id DESC)
--#
CREATE INDEX IF NOT EXISTS community_mentions_thread_idx ON community_mentions (source, thread_id)
--#
CREATE INDEX IF NOT EXISTS community_mentions_purposes_idx ON community_mentions USING GIN (purposes)
--#
CREATE TABLE IF NOT EXISTS community_drafts (
  id         BIGSERIAL      PRIMARY KEY,
  mention_id BIGINT         NOT NULL REFERENCES community_mentions (id) ON DELETE CASCADE,
  body       TEXT           NOT NULL,
  model      TEXT           NOT NULL,
  cost_usd   NUMERIC(10, 6) NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  created_by TEXT           NOT NULL,
  created_at TIMESTAMPTZ    NOT NULL DEFAULT NOW()
)
--#
CREATE INDEX IF NOT EXISTS community_drafts_mention_idx ON community_drafts (mention_id, created_at DESC)
--#
CREATE TABLE IF NOT EXISTS community_queries (
  id         BIGSERIAL   PRIMARY KEY,
  source     TEXT        NOT NULL,
  kind       TEXT        NOT NULL DEFAULT 'search' CHECK (kind IN ('search', 'thread-watch')),
  query      TEXT        NOT NULL,
  purpose    TEXT        NOT NULL DEFAULT 'mention' CHECK (purpose IN ('mention', 'threat-intel')),
  enabled    BOOLEAN     NOT NULL DEFAULT TRUE,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (source, kind, query, purpose)
)
--#
CREATE TABLE IF NOT EXISTS community_collector_state (
  source           TEXT        NOT NULL,
  scope_key        TEXT        NOT NULL DEFAULT '',
  last_ok_at       TIMESTAMPTZ,
  last_attempt_at  TIMESTAMPTZ,
  last_error       TEXT,
  cursor           BIGINT      NOT NULL DEFAULT 0 CHECK (cursor >= 0),
  backfill_ceiling BIGINT      CHECK (backfill_ceiling IS NULL OR backfill_ceiling >= 0),
  PRIMARY KEY (source, scope_key)
)
