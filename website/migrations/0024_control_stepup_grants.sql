-- Mission Control S0 step-up: single-use grants bound to (session, action, sha256(input)), 5 minute TTL.
CREATE TABLE IF NOT EXISTS control_stepup_grants (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  action TEXT NOT NULL,
  input_sha256 TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
--#
CREATE INDEX IF NOT EXISTS control_stepup_grants_lookup_idx ON control_stepup_grants (session_id, action, input_sha256);
