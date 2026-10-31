-- Mission Control S0 step-up: registered passkeys (ADR-008 section 2.4). Additive, idempotent.
CREATE TABLE IF NOT EXISTS control_passkeys (
  credential_id TEXT PRIMARY KEY,
  login TEXT NOT NULL,
  public_key TEXT NOT NULL,
  counter BIGINT NOT NULL DEFAULT 0,
  transports TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ
);
--#
CREATE INDEX IF NOT EXISTS control_passkeys_login_idx ON control_passkeys (login);
