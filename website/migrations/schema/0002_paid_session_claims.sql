-- 0002 paid_session_claims: one row per (checkout session, capability) that a paid
-- one-time session has been spent on. A run claims its row with one guarded statement
-- BEFORE it starts (lib/paid-session-claims.js); a failed run releases it, a completed
-- run keeps it, so a session id (it sits in the success-page URL) is not a reusable token.
-- Additive only: a new table, nothing existing is touched.
--#
CREATE TABLE IF NOT EXISTS paid_session_claims (
  session_id  TEXT NOT NULL,
  kind        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'running',
  attempts    INTEGER NOT NULL DEFAULT 1,
  target_key  TEXT NOT NULL,
  tier        TEXT,
  claimed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  PRIMARY KEY (session_id, kind)
)
