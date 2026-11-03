-- The scan worker's database identity (ADR-010). Idempotent; run as a superuser
-- (or the database owner with CREATEROLE) against the application database AFTER
-- the web app has created its schema:  psql -X -v ON_ERROR_STOP=1 -d gatetest -f <this file>
--
-- Design: the role holds NO password. The worker connects over the local unix
-- socket as the OS user of the same name, and Postgres authenticates it by the
-- kernel's peer credentials (pg_hba "local all all peer", the Ubuntu default), so
-- there is no database secret in the worker's environment, unit file or disk.
--
-- What it may do: claim a queued row, heartbeat and release its capacity slot,
-- write the outcome of a row it holds, read its own per-job read-only repository
-- credential and delete it. What it may not do: read or write any other table,
-- read a finished row's findings or error text (column grants), see an `api`-host row (row-level security), insert or delete queue rows, change what a row says about the repo it
-- scans, run DDL, bypass row-level security, or open more than a few sessions.

DO $$
BEGIN
  IF to_regclass('public.scan_queue') IS NULL OR to_regclass('public.scan_slots') IS NULL THEN
    RAISE EXCEPTION 'scan_queue / scan_slots do not exist: start the web app (it creates the schema) before applying the scan role';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gatetest-scan') THEN
    CREATE ROLE "gatetest-scan" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 8;
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO "gatetest-scan"', current_database());
END $$;

ALTER ROLE "gatetest-scan" SET statement_timeout = '30s';
ALTER ROLE "gatetest-scan" SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE "gatetest-scan" SET lock_timeout = '10s';
ALTER ROLE "gatetest-scan" SET search_path = public;
ALTER ROLE "gatetest-scan" SET row_security = on;

-- Start from nothing, then grant exactly what the worker's queue calls need.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "gatetest-scan";
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM "gatetest-scan";
REVOKE CREATE ON SCHEMA public FROM "gatetest-scan";
GRANT USAGE ON SCHEMA public TO "gatetest-scan";

-- The per-job credential the web side mints before a row becomes claimable: a
-- read-only, single-repository token with a short expiry. Absent for a public
-- repository (the worker then reads the anonymous archive).
CREATE TABLE IF NOT EXISTS scan_job_credentials (
  job_id BIGINT PRIMARY KEY REFERENCES scan_queue(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  minted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- result_json and last_error are deliberately not readable: a finished row's
-- findings belong to its customer, and the worker never needs them back.
GRANT SELECT (id, event_id, repository, sha, ref, pull_request_number, host, status, attempts,
              base_sha, triggered_by, metadata, next_run_at, started_at, completed_at, created_at)
  ON scan_queue TO "gatetest-scan";
GRANT UPDATE (status, attempts, started_at, completed_at, next_run_at, last_error, result_json)
  ON scan_queue TO "gatetest-scan";
GRANT SELECT, UPDATE ON scan_slots TO "gatetest-scan";
GRANT SELECT, DELETE ON scan_job_credentials TO "gatetest-scan";

-- Row-level security (the owner, the web app's role, is unaffected: the table is
-- not FORCEd). The role sees repository-host rows only ('gluecron', 'github'):
-- `api`-host rows (a customer-supplied URL or a bare website) keep running inline
-- until their lane is built (ADR-010 stage 3), so the claim cannot pick one up and
-- mishandle it. It may change only a queued or running row of those hosts. Its
-- SELECT policy has no status test because an UPDATE ... RETURNING must be able to
-- read the row it just wrote (a finished one); what it can read of such a row is
-- limited by the column grant above, which leaves out the findings.
ALTER TABLE scan_queue ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS scan_worker_select ON scan_queue;
DROP POLICY IF EXISTS scan_worker_update ON scan_queue;
CREATE POLICY scan_worker_select ON scan_queue FOR SELECT TO "gatetest-scan"
  USING (host IN ('gluecron', 'github'));
CREATE POLICY scan_worker_update ON scan_queue FOR UPDATE TO "gatetest-scan"
  USING (status IN ('queued', 'running') AND host IN ('gluecron', 'github'))
  WITH CHECK (host IN ('gluecron', 'github') AND status IN ('running', 'queued', 'done', 'failed', 'dead', 'not_checked'));
