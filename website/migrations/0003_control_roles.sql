-- Mission Control (ADR-008) 0003: viewer < operator < owner. The owner is seeded from GATETEST_ADMIN_USERNAMES.
CREATE TABLE IF NOT EXISTS control_roles (
  login      TEXT PRIMARY KEY,
  role       TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'owner')),
  granted_by TEXT NOT NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
