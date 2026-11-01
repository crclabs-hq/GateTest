-- Mission Control (ADR-008) 0007: per-tenant quota, rate override and abuse quarantine.
CREATE TABLE IF NOT EXISTS control_tenant_controls (
  tenant          TEXT PRIMARY KEY,
  quota           INTEGER CHECK (quota IS NULL OR quota >= 0),
  rate_override   INTEGER CHECK (rate_override IS NULL OR rate_override >= 0),
  quarantined_at  TIMESTAMPTZ,
  reason          TEXT,
  updated_by      TEXT NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
