-- Mission Control S0 step-up: WebAuthn challenges, TTL in Postgres (never in process memory).
CREATE TABLE IF NOT EXISTS control_stepup_challenges (
  challenge TEXT PRIMARY KEY,
  login TEXT NOT NULL,
  kind TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ
);
