-- GateTest GT-S.20: Least-privilege PostgreSQL role separation (ADR-015 section 4).
-- Idempotent; run as superuser against the target DB:
--   psql -X -q -v ON_ERROR_STOP=1 -d gatetest -f - < website/migrations/roles/pg-app-roles.sql
-- Peer auth only (no passwords): gatetest_migrator (DDL/schema owner), gatetest_app (DML-only, NOINHERIT).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'gatetest_migrator') THEN
    CREATE ROLE gatetest_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'gatetest_app') THEN
    CREATE ROLE gatetest_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
  END IF;
END $$;

ALTER ROLE gatetest_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE gatetest_migrator SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE gatetest_migrator SET search_path = public;

ALTER ROLE gatetest_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
ALTER ROLE gatetest_app SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE gatetest_app SET search_path = public;

-- Never allow gatetest_app membership in gatetest_migrator or any superuser/bypassrls role (fail closed on indirect drift).
DO $$
DECLARE
  priv_role text;
BEGIN
  IF pg_has_role('gatetest_app', 'gatetest_migrator', 'MEMBER') THEN
    REVOKE gatetest_migrator FROM gatetest_app;
  END IF;
  IF pg_has_role('gatetest_app', 'gatetest_migrator', 'MEMBER') THEN
    RAISE EXCEPTION 'gatetest_app still holds indirect membership in gatetest_migrator; revoke intermediate role grants first';
  END IF;
  SELECT rolname INTO priv_role FROM pg_catalog.pg_roles
  WHERE rolname <> 'gatetest_app' AND (rolsuper OR rolbypassrls) AND pg_has_role('gatetest_app', oid, 'MEMBER')
  ORDER BY rolname LIMIT 1;
  IF priv_role IS NOT NULL THEN
    RAISE EXCEPTION 'gatetest_app holds membership in privileged role "%"; revoke role grants first', priv_role;
  END IF;
END $$;

-- Harden database-level privileges (heals CREATE and TEMPORARY drift).
DO $$
DECLARE
  db_name text := current_database();
BEGIN
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', db_name);
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM gatetest_app', db_name);
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM gatetest_migrator', db_name);
  EXECUTE format('GRANT CONNECT, TEMPORARY ON DATABASE %I TO gatetest_migrator', db_name);
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO gatetest_app', db_name);
END $$;

-- Harden schema public: owned by gatetest_migrator; runtime role gets USAGE only.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO gatetest_migrator;
GRANT USAGE, CREATE ON SCHEMA public TO gatetest_migrator;
REVOKE ALL ON SCHEMA public FROM gatetest_app;
REVOKE CREATE ON SCHEMA public FROM gatetest_app;
GRANT USAGE ON SCHEMA public TO gatetest_app;

-- Transfer non-extension tables/views/matviews (then standalone sequences) in public to gatetest_migrator,
-- and revoke EXECUTE on non-extension routines in public from PUBLIC and gatetest_app.
DO $$
DECLARE
  migrator_oid oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'gatetest_migrator');
  obj record;
BEGIN
  FOR obj IN
    SELECT c.relname, c.relkind FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm') AND c.relowner <> migrator_oid
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
    ORDER BY CASE c.relkind WHEN 'p' THEN 1 WHEN 'r' THEN 2 WHEN 'v' THEN 3 ELSE 4 END, c.relname
  LOOP
    EXECUTE format(CASE obj.relkind
      WHEN 'v' THEN 'ALTER VIEW public.%I OWNER TO gatetest_migrator'
      WHEN 'm' THEN 'ALTER MATERIALIZED VIEW public.%I OWNER TO gatetest_migrator'
      ELSE 'ALTER TABLE public.%I OWNER TO gatetest_migrator'
    END, obj.relname);
  END LOOP;

  FOR obj IN
    SELECT c.relname FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'S' AND c.relowner <> migrator_oid
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
    ORDER BY c.relname
  LOOP
    EXECUTE format('ALTER SEQUENCE public.%I OWNER TO gatetest_migrator', obj.relname);
  END LOOP;

  FOR obj IN
    SELECT p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    ORDER BY p.proname, p.oid
  LOOP
    EXECUTE format('REVOKE ALL ON ROUTINE public.%I(%s) FROM PUBLIC, gatetest_app', obj.proname, obj.args);
  END LOOP;
END $$;

-- Existing tables and sequences in schema public: DML-only for gatetest_app.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM gatetest_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM gatetest_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO gatetest_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gatetest_app;

-- Future objects created by gatetest_migrator inherit DML-only runtime grants;
-- global (schema-less) REVOKE on FUNCTIONS removes PostgreSQL's built-in PUBLIC execute grant.
ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator IN SCHEMA public REVOKE ALL ON TABLES FROM gatetest_app;
ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO gatetest_app;
ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator IN SCHEMA public REVOKE ALL ON SEQUENCES FROM gatetest_app;
ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO gatetest_app;
ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator REVOKE ALL ON FUNCTIONS FROM gatetest_app;
