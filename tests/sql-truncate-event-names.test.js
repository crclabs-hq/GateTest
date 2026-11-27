'use strict';

// Merjax PR 10341 (drizzle/0311_audit_log_append_only.sql): a migration that REFUSES TRUNCATE was blocked as one that
// performs it. A TRUNCATE word that is a trigger event (`BEFORE|AFTER|INSTEAD OF|OR TRUNCATE`), a privilege
// (`GRANT|REVOKE TRUNCATE`), a compared value (`TG_OP = 'TRUNCATE'`), a RAISE message or a comment is not a statement.
// Real statements (bare, TABLE, a list, in a DO block, in an EXECUTE string) keep firing.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { analyzeSql } = require('../src/core/migration-history');

const truncates = (sql) => analyzeSql(sql).destructive.filter((d) => d.rule === 'truncate').length;

describe('TRUNCATE that is not a statement stays quiet', () => {
  const quiet = {
    'trigger BEFORE': 'CREATE TRIGGER t BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION f();',
    'trigger AFTER ... OR': 'CREATE TRIGGER t AFTER INSERT OR TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION f();',
    'trigger INSTEAD OF': 'CREATE TRIGGER t INSTEAD OF TRUNCATE ON v EXECUTE FUNCTION f();',
    GRANT: 'GRANT TRUNCATE ON audit_log TO bob;',
    'GRANT list': 'GRANT SELECT, TRUNCATE, INSERT ON audit_log TO bob;',
    REVOKE: 'REVOKE TRUNCATE ON audit_log FROM bob;',
    'compared value': "DO $$ BEGIN IF TG_OP = 'TRUNCATE' THEN RETURN NULL; END IF; END $$;",
    'IN list': "DO $$ BEGIN IF TG_OP IN ('DELETE', 'TRUNCATE') THEN RETURN NULL; END IF; END $$;",
    'RAISE message': "DO $$ BEGIN RAISE EXCEPTION 'TRUNCATE refused'; END $$;",
    'RAISE prose': "DO $$ BEGIN RAISE EXCEPTION 'truncate of audit_log refused: %', TG_OP; END $$;",
    'line comment': '-- TRUNCATE audit_log;\nSELECT 1;',
    'block comment': '/* TRUNCATE audit_log; */ SELECT 1;',
  };
  for (const [name, sql] of Object.entries(quiet)) it(`QUIET: ${name}`, () => assert.equal(truncates(sql), 0));
});

describe('real TRUNCATE statements still fire', () => {
  const loud = {
    bare: 'TRUNCATE audit_log;',
    TABLE: 'TRUNCATE TABLE x CASCADE;',
    list: 'truncate x, y;',
    'in a DO block': 'DO $$ BEGIN TRUNCATE audit_log; END $$;',
    'in an EXECUTE string': "DO $$ BEGIN EXECUTE 'TRUNCATE audit_log'; END $$;",
    'EXECUTE format': "DO $$ BEGIN EXECUTE format('TRUNCATE %I', t); END $$;",
    'after a RAISE statement': "DO $$ BEGIN RAISE NOTICE 'clearing'; EXECUTE 'TRUNCATE audit_log'; END $$;",
    'next to a trigger': 'CREATE TRIGGER t BEFORE TRUNCATE ON a FOR EACH STATEMENT EXECUTE FUNCTION f();\nTRUNCATE b;',
    'concatenated prefix': "DO $$ BEGIN EXECUTE 'TRUNCATE ' || tbl; END $$;",
    'quote_ident prefix': "DO $$ BEGIN EXECUTE 'TRUNCATE ' || quote_ident(t); END $$;",
    'assigned then executed': "DO $$ DECLARE x text; BEGIN x := 'TRUNCATE t'; EXECUTE x; END $$;",
    'TABLE prefix': "DO $$ BEGIN EXECUTE 'TRUNCATE TABLE ' || tbl; END $$;",
    'after a breakpoint comment': 'DROP TRIGGER IF EXISTS t ON a\n--> statement-breakpoint\nTRUNCATE b',
  };
  for (const [name, sql] of Object.entries(loud)) it(`FIRES: ${name}`, () => assert.equal(truncates(sql), 1));
});
