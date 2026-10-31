-- Mission Control (ADR-008) 0001: the chained, append-only audit log.
-- Idempotent: the runner applies it once, but a crash before the ledger row is written re-runs it.
-- Statements are separated by a line holding only "--;;" (dollar-quoted bodies stay whole).
CREATE TABLE IF NOT EXISTS control_audit (
  seq          BIGINT PRIMARY KEY,
  at           TEXT   NOT NULL,
  actor        TEXT   NOT NULL,
  role         TEXT   NOT NULL,
  ip           TEXT   NOT NULL,
  ua           TEXT   NOT NULL,
  action       TEXT   NOT NULL,
  input_sha256 TEXT   NOT NULL,
  before_state JSONB,
  after_state  JSONB,
  prev_hash    TEXT   NOT NULL UNIQUE,
  entry_hash   TEXT   NOT NULL UNIQUE
)
--;;
CREATE OR REPLACE FUNCTION control_audit_refuse() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'control_audit is append-only: % refused', TG_OP;
END;
$$ LANGUAGE plpgsql
--;;
DROP TRIGGER IF EXISTS control_audit_no_change ON control_audit
--;;
CREATE TRIGGER control_audit_no_change BEFORE UPDATE OR DELETE ON control_audit
  FOR EACH ROW EXECUTE FUNCTION control_audit_refuse()
--;;
DROP TRIGGER IF EXISTS control_audit_no_truncate ON control_audit
--;;
CREATE TRIGGER control_audit_no_truncate BEFORE TRUNCATE ON control_audit
  FOR EACH STATEMENT EXECUTE FUNCTION control_audit_refuse()
