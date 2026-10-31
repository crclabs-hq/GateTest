-- Mission Control S0 step-up: failed attempts per (login, hashed ip) and the 24h lockouts they trigger.
CREATE TABLE IF NOT EXISTS control_stepup_attempts (
  id BIGSERIAL PRIMARY KEY,
  login TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
--#
CREATE INDEX IF NOT EXISTS control_stepup_attempts_lookup_idx ON control_stepup_attempts (login, ip_hash, failed_at);
--#
CREATE TABLE IF NOT EXISTS control_stepup_lockouts (
  login TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  locked_until TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (login, ip_hash)
);
