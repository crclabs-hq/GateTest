-- Mission Control (ADR-008) 0002: console sessions. id is sha256(cookie token), never the token.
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
--;;
CREATE INDEX IF NOT EXISTS control_sessions_login_idx ON control_sessions (login)
