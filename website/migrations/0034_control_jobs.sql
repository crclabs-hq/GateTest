-- Mission Control (ADR-015 A06) 0034: long work an admin action enqueues and the worker tick drains.
-- state is queued | running | done | failed; "stale" is derived (running with an expired lease), never stored.
-- dedupe_key makes an enqueue idempotent: the same (kind, dedupe_key) is one job, whatever the state.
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
--;;
CREATE UNIQUE INDEX IF NOT EXISTS control_jobs_dedupe_idx ON control_jobs (kind, dedupe_key)
--;;
CREATE INDEX IF NOT EXISTS control_jobs_claim_idx ON control_jobs (run_after, id) WHERE state IN ('queued', 'running')
--;;
-- The outbox is purged by age (7 days); this makes the range delete an index scan.
CREATE INDEX IF NOT EXISTS control_events_at_idx ON control_events (at)
