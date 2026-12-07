-- GateTest GT-S.20: Least-privilege PostgreSQL role separation (ADR-015 section 4).
-- Idempotent; run as superuser (postgres) against the target application database:
--   psql -X -q -v ON_ERROR_STOP=1 -d gatetest -f - < scripts/new-box/pg-app-roles.sql
--
-- Roles provisioned (peer authentication over unix socket; no database passwords):
--   1. gatetest_migrator: schema & table owner for DDL migrations.
--      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS.
--   2. gatetest_app: least-privilege runtime application role.
--      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT.
--      Holds USAGE (never CREATE) on schema public and DML-only grants
--      (SELECT, INSERT, UPDATE, DELETE on tables; USAGE, SELECT on sequences)
--      on existing and future objects owned by gatetest_migrator.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'gatetest_migrator') THEN
    CREATE ROLE gatetest_migrator
      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'gatetest_app') THEN
    CREATE ROLE gatetest_app
      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
  END IF;
END $$;

-- Re-enforce role attributes on every run so privilege drift is healed automatically.
ALTER ROLE gatetest_migrator
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE gatetest_migrator SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE gatetest_migrator SET search_path = public;

ALTER ROLE gatetest_app
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
ALTER ROLE gatetest_app SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE gatetest_app SET search_path = public;

-- Never allow gatetest_app to inherit or belong to gatetest_migrator.
DO $$
BEGIN
  IF pg_has_role('gatetest_app', 'gatetest_migrator', 'MEMBER') THEN
    REVOKE gatetest_migrator FROM gatetest_app;
  END IF;
END $$;

-- Harden database-level privileges on the current application database.
DO $$
DECLARE
  db_name text := current_database();
BEGIN
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', db_name);
  EXECUTE format('REVOKE CREATE ON DATABASE %I FROM gatetest_app', db_name);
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

-- Existing tables and sequences in schema public: DML-only for gatetest_app.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM gatetest_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM gatetest_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO gatetest_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gatetest_app;

-- Future objects created by gatetest_migrator inherit DML-only runtime grants.
ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator IN SCHEMA public
  REVOKE ALL ON TABLES FROM gatetest_app;
ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO gatetest_app;

ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM gatetest_app;
ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO gatetest_app;

ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator IN SCHEMA public
  REVOKE ALL ON FUNCTIONS FROM PUBLIC;
