'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { splitDumpStatements, schemaNames, functionOf, triggerOf } = require('./helpers/ddl-extract');

describe('splitDumpStatements keeps dollar-quoted bodies whole', () => {
  it('control: a function body with inner semicolons is one statement', () => {
    const fn = 'CREATE FUNCTION f() RETURNS trigger AS $$\nBEGIN\n  IF x THEN\n    NEW.a := 1;\n  END IF;\n  RETURN NEW;\nEND\n$$ LANGUAGE plpgsql';
    assert.deepEqual(splitDumpStatements(`${fn};\nCREATE TABLE t (id int);\n`), [fn, 'CREATE TABLE t (id int)']);
  });
  it('tagged quotes, nested other tags and quotes/comments hiding semicolons', () => {
    const a = "CREATE FUNCTION g() RETURNS int AS $fn$ SELECT $$;$$; SELECT ';' $fn$ LANGUAGE sql";
    const b = "COMMENT ON TABLE t IS 'a;b'";
    const c = 'SELECT 1 /* ; */';
    assert.deepEqual(splitDumpStatements(`${a};${b};${c};`), [a, b, c]);
  });
  it('quiet control: the naive split really would cut it (what the old splitter did)', () => {
    assert.equal('A $$ x;\ny $$;\nB'.split(/;\n/).length, 3);
    assert.equal(splitDumpStatements('A $$ x;\ny $$;\nB').length, 2);
  });
});

describe('schemaNames collects functions and triggers', () => {
  it('reads CREATE [OR REPLACE] FUNCTION and CREATE TRIGGER names, not DROP or comments', () => {
    const n = schemaNames([
      'CREATE OR REPLACE FUNCTION public.fill_it() RETURNS trigger AS $f$ BEGIN RETURN NEW; END $f$ LANGUAGE plpgsql',
      'CREATE TRIGGER fill_it_trg BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION fill_it()',
      'DROP TRIGGER IF EXISTS fill_it_trg ON t',
      'CREATE TABLE IF NOT EXISTS t (id int)',
    ]);
    assert.deepEqual(n.functions, ['fill_it']);
    assert.deepEqual(n.triggers, ['fill_it_trg']);
    assert.deepEqual(n.tables, ['t']);
    assert.equal(functionOf('SELECT 1'), undefined);
    assert.equal(triggerOf('CREATE TABLE x (id int)'), undefined);
  });
});
