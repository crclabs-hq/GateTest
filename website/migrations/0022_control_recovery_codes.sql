-- Mission Control S0 step-up: single-use recovery codes, stored hashed.
CREATE TABLE IF NOT EXISTS control_recovery_codes (
  id BIGSERIAL PRIMARY KEY,
  login TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
--#
CREATE INDEX IF NOT EXISTS control_recovery_codes_lookup_idx ON control_recovery_codes (login, code_hash);
