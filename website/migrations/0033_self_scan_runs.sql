-- Mission Control S0: durable self-scan history (replaces the in-memory ring).
CREATE TABLE IF NOT EXISTS self_scan_runs (
  id                    BIGSERIAL PRIMARY KEY,
  gate_status           TEXT        NOT NULL,
  error_count           INTEGER     NOT NULL,
  warning_count         INTEGER     NOT NULL,
  modules_passed_count  INTEGER     NOT NULL,
  modules_total_count   INTEGER     NOT NULL,
  scanned_at            TIMESTAMPTZ NOT NULL,
  commit_sha            TEXT        NOT NULL,
  received_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS self_scan_runs_received_idx ON self_scan_runs (received_at DESC);
