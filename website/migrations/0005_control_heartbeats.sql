-- Mission Control (ADR-008) 0005: one row per beat source (worker tick, watches tick, medic, routines, pull-deploy), upserted.
CREATE TABLE IF NOT EXISTS control_heartbeats (
  source  TEXT PRIMARY KEY,
  beat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  state   TEXT NOT NULL,
  detail  JSONB NOT NULL DEFAULT '{}'::jsonb
)
