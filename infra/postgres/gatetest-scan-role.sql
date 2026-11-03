-- The scan worker's database identity (ADR-010). Idempotent; run as a superuser
-- (or the database owner with CREATEROLE) against the application database AFTER
-- the web app has created its schema:  psql -X -v ON_ERROR_STOP=1 -d gatetest -f <this file>
--
-- Design: the role holds NO password and NO table right. It connects over the
-- local unix socket as the OS user of the same name (peer authentication, the
-- Ubuntu default `local all all peer`) and can do exactly one thing: EXECUTE five
-- SECURITY DEFINER functions. Every function after the claim is bound to the
-- claim token the claim returned (a random uuid only the claiming supervisor
-- holds; the role has no way to read it back from the table), so even a hijacked
-- session cannot read another job's credential, delete one, heartbeat or finish a
-- row it did not claim. The per-job CHILD process never has a database
-- connection at all (it runs as a different uid with no socket visible).
--
-- The functions are owned by the table owner (not a superuser) and pin
-- search_path. They port the claim, heartbeat, markDone and markFailed statements
-- of website/app/lib/scan-queue-store.js (tests/heavy/scan-worker-real-postgres
-- holds the two in step) and add the claim token and the host scope.

DO $$
BEGIN
  IF to_regclass('public.scan_queue') IS NULL OR to_regclass('public.scan_slots') IS NULL THEN
    RAISE EXCEPTION 'scan_queue / scan_slots do not exist: start the web app (it creates the schema) before applying the scan role';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gatetest-scan') THEN
    CREATE ROLE "gatetest-scan" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 4;
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO "gatetest-scan"', current_database());
END $$;

ALTER ROLE "gatetest-scan" SET statement_timeout = '30s';
ALTER ROLE "gatetest-scan" SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE "gatetest-scan" SET lock_timeout = '10s';
ALTER ROLE "gatetest-scan" SET search_path = public;

-- Nothing on any table, sequence or function except what is granted below.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "gatetest-scan";
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM "gatetest-scan";
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM "gatetest-scan";
REVOKE CREATE ON SCHEMA public FROM "gatetest-scan";
GRANT USAGE ON SCHEMA public TO "gatetest-scan";

-- Earlier revisions granted column rights and enabled row-level security; the
-- functions replace both.
DROP POLICY IF EXISTS scan_worker_select ON scan_queue;
DROP POLICY IF EXISTS scan_worker_update ON scan_queue;
ALTER TABLE scan_queue DISABLE ROW LEVEL SECURITY;

ALTER TABLE scan_queue ADD COLUMN IF NOT EXISTS claim_token TEXT;

-- The per-job credential the web side mints before a row becomes claimable: a
-- read-only, single-repository token with a short expiry. Absent for a public
-- repository (the worker then reads the anonymous archive).
CREATE TABLE IF NOT EXISTS scan_job_credentials (
  job_id BIGINT PRIMARY KEY REFERENCES scan_queue(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  minted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
REVOKE ALL ON scan_job_credentials FROM PUBLIC;

-- Claim: the caller's concurrency is a request, never a setting. The server pins it:
-- LEAST(requested, 2) here (the web store's default cap, SCAN_CONCURRENCY_DEFAULT), so a
-- caller passing 32 still gets at most two slots. Raising the cap is an edit to this file.
-- One queued repository-host row together with a free capacity slot, in
-- one statement (the shape of runSlotClaim). Returns the claim token.
CREATE OR REPLACE FUNCTION public.scan_worker_claim(p_concurrency int)
RETURNS TABLE (outcome text, id bigint, event_id text, repository text, sha text, ref text,
               pull_request_number int, host text, attempts int, base_sha text, claim_token text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $f$
  WITH cfg AS (
    SELECT LEAST(GREATEST(p_concurrency, 1), 2) AS n, 90 AS stale_s, 5 AS max_attempts
  ), slot AS (
    SELECT s.slot FROM public.scan_slots s, cfg
    WHERE s.slot <= cfg.n
      AND (s.job_id IS NULL OR s.claimed_at < NOW() - make_interval(secs => cfg.stale_s))
      AND NOT EXISTS (SELECT 1 FROM public.scan_slots o
                      WHERE o.slot > cfg.n AND o.job_id IS NOT NULL
                        AND o.claimed_at >= NOW() - make_interval(secs => cfg.stale_s))
    ORDER BY s.slot
    FOR UPDATE OF s SKIP LOCKED
    LIMIT 1
  ), next AS (
    SELECT q.id FROM public.scan_queue q, cfg
    WHERE EXISTS (SELECT 1 FROM slot)
      AND q.status = 'queued' AND q.next_run_at <= NOW() AND q.attempts < cfg.max_attempts
      AND q.host IN ('gluecron', 'github')
    ORDER BY q.next_run_at ASC, q.id ASC
    FOR UPDATE OF q SKIP LOCKED
    LIMIT 1
  ), claimed AS (
    UPDATE public.scan_queue q
    SET status = 'running', attempts = q.attempts + 1, started_at = NOW(),
        claim_token = gen_random_uuid()::text
    FROM next WHERE q.id = next.id
    RETURNING q.id, q.event_id, q.repository, q.sha, q.ref, q.pull_request_number, q.host,
              q.attempts, q.base_sha, q.claim_token
  ), taken AS (
    UPDATE public.scan_slots s
    SET job_id = claimed.id, attempts = claimed.attempts, claimed_at = NOW()
    FROM slot, claimed WHERE s.slot = slot.slot
    RETURNING s.slot
  )
  SELECT 'claimed'::text, c.id, c.event_id, c.repository, c.sha, c.ref, c.pull_request_number,
         c.host, c.attempts, c.base_sha, c.claim_token
  FROM claimed c
  UNION ALL
  SELECT 'at-cap'::text, NULL::bigint, NULL::text, NULL::text, NULL::text, NULL::text,
         NULL::int, NULL::text, NULL::int, NULL::text, NULL::text
  WHERE NOT EXISTS (SELECT 1 FROM slot)
    AND EXISTS (SELECT 1 FROM public.scan_queue d, cfg
                WHERE d.status = 'queued' AND d.next_run_at <= NOW()
                  AND d.attempts < cfg.max_attempts AND d.host IN ('gluecron', 'github'))
$f$;

-- Heartbeat the slot of a row this claim token holds.
CREATE OR REPLACE FUNCTION public.scan_worker_heartbeat(p_id bigint, p_token text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $f$
  WITH ok AS (
    SELECT q.id, q.attempts FROM public.scan_queue q
    WHERE q.id = p_id AND q.status = 'running' AND q.claim_token = p_token
  ), beat AS (
    UPDATE public.scan_slots s SET claimed_at = NOW()
    FROM ok WHERE s.job_id = ok.id AND s.attempts = ok.attempts
    RETURNING s.slot
  )
  SELECT EXISTS (SELECT 1 FROM beat)
$f$;

-- The credential of the row this claim token holds, and no other.
CREATE OR REPLACE FUNCTION public.scan_worker_credential(p_id bigint, p_token text)
RETURNS TABLE (token text, expires_at timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $f$
  SELECT c.token, c.expires_at
  FROM public.scan_job_credentials c
  JOIN public.scan_queue q ON q.id = c.job_id
  WHERE c.job_id = p_id AND q.status = 'running' AND q.claim_token = p_token
$f$;

-- Finish the row this claim token holds. p_outcome: 'done' (stores p_result),
-- 'retry' (requeues with the store's backoff) or 'dead' (terminal failure). The
-- slot is released and the credential deleted in the same statement.
CREATE OR REPLACE FUNCTION public.scan_worker_finish(p_id bigint, p_token text, p_outcome text,
                                                      p_result jsonb, p_error text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $f$
DECLARE
  tries int;
BEGIN
  IF p_outcome NOT IN ('done', 'retry', 'dead') THEN
    RAISE EXCEPTION 'scan_worker_finish: unknown outcome %', p_outcome;
  END IF;
  SELECT q.attempts INTO tries FROM public.scan_queue q
   WHERE q.id = p_id AND q.status = 'running' AND q.claim_token = p_token FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_outcome = 'done' THEN
    UPDATE public.scan_queue SET status = 'done', result_json = p_result, completed_at = NOW(),
           last_error = NULL, claim_token = NULL WHERE id = p_id;
  ELSIF p_outcome = 'retry' THEN
    UPDATE public.scan_queue SET status = 'queued', last_error = left(coalesce(p_error, 'unknown error'), 1000),
           next_run_at = NOW() + make_interval(secs => (ARRAY[30, 120, 300, 900, 1800])[LEAST(GREATEST(tries, 1), 5)]),
           claim_token = NULL WHERE id = p_id;
  ELSE
    UPDATE public.scan_queue SET status = 'dead', last_error = left(coalesce(p_error, 'unknown error'), 1000),
           completed_at = NOW(), claim_token = NULL WHERE id = p_id;
  END IF;
  UPDATE public.scan_slots SET job_id = NULL, attempts = NULL, claimed_at = NULL
   WHERE job_id = p_id AND attempts = tries;
  IF p_outcome <> 'retry' THEN
    DELETE FROM public.scan_job_credentials WHERE job_id = p_id;
  END IF;
  RETURN true;
END
$f$;

-- Functions run as the table owner, never as a superuser; only the scan role may call them.
DO $$
DECLARE
  owner_name text;
  fn text;
BEGIN
  SELECT pg_get_userbyid(relowner) INTO owner_name FROM pg_class WHERE oid = 'public.scan_queue'::regclass;
  EXECUTE format('ALTER TABLE public.scan_job_credentials OWNER TO %I', owner_name);
  FOREACH fn IN ARRAY ARRAY[
    'scan_worker_claim(int)', 'scan_worker_heartbeat(bigint, text)', 'scan_worker_credential(bigint, text)',
    'scan_worker_finish(bigint, text, text, jsonb, text)'] LOOP
    EXECUTE format('ALTER FUNCTION public.%s OWNER TO %I', fn, owner_name);
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO "gatetest-scan"', fn);
  END LOOP;
END $$;
