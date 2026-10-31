-- Mission Control (ADR-008) 0006: severity overrides for hosted scans only; before/after live in the audit row.
CREATE TABLE IF NOT EXISTS control_severity_overrides (
  module   TEXT NOT NULL,
  rule     TEXT NOT NULL DEFAULT '*',
  severity TEXT NOT NULL CHECK (severity IN ('error', 'warning', 'info')),
  reason   TEXT NOT NULL,
  set_by   TEXT NOT NULL,
  set_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (module, rule)
)
