-- Mission Control S0 step-up: TOTP secret (vault-encrypted) and the last accepted step (replay guard).
CREATE TABLE IF NOT EXISTS control_totp (
  login TEXT PRIMARY KEY,
  secret_ct TEXT NOT NULL,
  secret_iv TEXT NOT NULL,
  secret_tag TEXT NOT NULL,
  key_version TEXT NOT NULL,
  confirmed_at TIMESTAMPTZ,
  last_step BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
