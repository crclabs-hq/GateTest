// ONE SCHEMA HOME (ADR-003 stage 1). DDL lives in website/migrations/; the files
// that still create tables inline are an explicit allow-list that only shrinks
// (stage 3 removes a file per store converted; stage 4 empties it). A new file
// with CREATE TABLE / ALTER TABLE / CREATE INDEX fails here.
//
// Control pair (Doctrine 3): the detector fires on a planted new file and on an
// allow-listed path, and stays quiet on a comment, on the SQL linter's own strings
// and on website/migrations/ itself. Then the real tree is judged by that detector.

'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { DDL_ALLOW_LIST, CONVERTED_STORES, NOT_DDL, filesWithDdl, statementsOf, schemaNames, ROOT } = require('./helpers/ddl-extract');
const { parseBlocks } = require('../website/app/lib/migrate/runner');
const { auditInlineDdlSprawl, discoverSchemaMigrations } = require('../src/core/schema-migration-runner');

const roots = [];
function plant(files) {
  const root = makeTempDir('gt-schema-home-');
  roots.push(root);
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

const DDL = 'const q = sql`CREATE TABLE IF NOT EXISTS planted (id INT)`;\n';

describe('the DDL detector (control pair)', () => {
  it('fires on a planted new file, on every DDL verb, in a quoted string too', () => {
    const root = plant({
      'website/app/lib/new-store.js': DDL,
      'scripts/alter.js': 'run("ALTER TABLE t ADD COLUMN IF NOT EXISTS c INT");\n',
      'src/idx.js': "run('CREATE UNIQUE INDEX IF NOT EXISTS i ON t (c)');\n",
    });
    assert.deepEqual(filesWithDdl(root), ['scripts/alter.js', 'src/idx.js', 'website/app/lib/new-store.js']);
  });
  it('is quiet on comments, on the linter\'s own strings and on website/migrations/', () => {
    const root = plant({
      'website/app/lib/note.js': `// CREATE TABLE IF NOT EXISTS commented (id INT)\n/* ALTER TABLE x ADD COLUMN y INT */\nconst a = 1;\n`,
      'src/modules/sql-migrations.js': DDL,
      'website/app/lib/scan-modules/migrations.ts': DDL,
      'website/migrations/schema/0002_x.sql': 'CREATE TABLE IF NOT EXISTS home (id INT)\n',
    });
    assert.deepEqual(filesWithDdl(root), []);
  });
  it('with an empty allow-list, any DDL outside website/migrations/ is a violation (LEDGER_OWNER is exempt)', () => {
    const root = plant({
      'website/app/lib/new-store.js': DDL,
      'website/app/lib/control/migrate-core.js': DDL,
      'website/app/lib/migrate/runner.js': DDL,
    });
    const found = filesWithDdl(root);
    assert.deepEqual(found.filter((f) => !DDL_ALLOW_LIST.includes(f)), ['website/app/lib/control/migrate-core.js', 'website/app/lib/new-store.js']);
    assert.ok(!found.includes('website/app/lib/migrate/runner.js'));
  });
});

describe('the real tree', () => {
  const found = filesWithDdl();

  it('no DDL outside website/migrations/ except the allow-list', () => {
    const extra = found.filter((f) => !DDL_ALLOW_LIST.includes(f));
    assert.deepEqual(extra, [], `new DDL belongs in a numbered file under website/migrations/schema/, not in: ${extra.join(', ')}`);
  });

  it('the allow-list only shrinks: an entry with no DDL left must be removed', () => {
    assert.deepEqual(DDL_ALLOW_LIST.filter((f) => !found.includes(f)), [], 'remove these from DDL_ALLOW_LIST in tests/helpers/ddl-extract.js');
  });

  it('the allow-list is sorted, unique and never lists the exempt linter files', () => {
    assert.deepEqual([...DDL_ALLOW_LIST], [...DDL_ALLOW_LIST].sort());
    assert.equal(new Set(DDL_ALLOW_LIST).size, DDL_ALLOW_LIST.length);
    assert.deepEqual(DDL_ALLOW_LIST.filter((f) => NOT_DDL.includes(f)), []);
    assert.equal(DDL_ALLOW_LIST.length, 0, 'DDL_ALLOW_LIST is locked at 0 (ADR-003 stage 4 / GT-4.3: one schema home)');
  });

  it('no allow-listed statement is built by interpolation (the extractor could not read it)', () => {
    const interp = DDL_ALLOW_LIST.flatMap((f) => statementsOf(f)).filter((s) => s.interpolated);
    assert.deepEqual(interp.map((s) => `${s.file}:${s.line}`), []);
  });
});

describe('baseline and stores cannot disagree', () => {
  const baseline = fs.readFileSync(path.join(ROOT, 'website', 'migrations', 'schema', '0001_baseline.sql'), 'utf8');
  const inBaseline = schemaNames(parseBlocks(baseline).blocks);
  const inStores = schemaNames(DDL_ALLOW_LIST.flatMap((f) => statementsOf(f)).map((s) => s.sql));

  // Stage 3 converts stores one batch at a time, so the baseline is a SUPERSET of what the
  // remaining stores create; the difference is exactly the converted stores' tables and indexes.
  const converted = Object.values(CONVERTED_STORES);
  const convertedTables = converted.flatMap((c) => c.tables).sort();
  const convertedIndexes = converted.flatMap((c) => c.indexes).sort();

  it('the baseline defines every table a remaining store creates', () => {
    assert.deepEqual(inStores.tables.filter((t) => !inBaseline.tables.includes(t)), [], 'a store creates a table the baseline lacks: add a migration');
    assert.equal(inBaseline.tables.length, 63);
  });

  it('the baseline defines every index a remaining store creates', () => {
    assert.deepEqual(inStores.indexes.filter((t) => !inBaseline.indexes.includes(t)), []);
  });

  it('every table and index only the baseline defines is claimed by a converted store', () => {
    // A converted store's table may ALSO still be created by another, unconverted file (fix_recipes
    // by app/api/recipes/route.ts until its own batch), so this is a subset check, not equality.
    assert.deepEqual(inBaseline.tables.filter((t) => !inStores.tables.includes(t) && !convertedTables.includes(t)), [], 'a table nobody creates and no converted store claims');
    assert.deepEqual(inBaseline.indexes.filter((t) => !inStores.indexes.includes(t) && !convertedIndexes.includes(t)), []);
  });

  it('every converted store keeps its tables and indexes in the baseline, and carries no DDL itself', () => {
    for (const [file, c] of Object.entries(CONVERTED_STORES)) {
      assert.deepEqual(c.tables.filter((t) => !inBaseline.tables.includes(t)), [], `${file}: table missing from the baseline`);
      assert.deepEqual(c.indexes.filter((i) => !inBaseline.indexes.includes(i)), [], `${file}: index missing from the baseline`);
      assert.ok(!DDL_ALLOW_LIST.includes(file), `${file} is converted: it must leave DDL_ALLOW_LIST`);
      assert.deepEqual(statementsOf(file), [], `${file} still carries DDL`);
    }
  });

  it('control: a converted store that lost its table from the baseline would be reported', () => {
    const without = inBaseline.tables.filter((t) => t !== 'notify_signups');
    assert.deepEqual(CONVERTED_STORES['website/app/lib/notify-store.js'].tables.filter((t) => !without.includes(t)), ['notify_signups']);
  });

  it('control: a planted store table would be reported as missing from the baseline', () => {
    const planted = schemaNames([...DDL_ALLOW_LIST.flatMap((f) => statementsOf(f)).map((s) => s.sql), 'CREATE TABLE IF NOT EXISTS planted_table (id INT)']);
    assert.deepEqual(planted.tables.filter((t) => !inBaseline.tables.includes(t)), ['planted_table']);
  });
});

describe('GT-4.3 stage 4: schema-migration-runner inline DDL sprawl & discovery guard', () => {
  it('auditInlineDdlSprawl confirms /api/db/init and all converted stores have zero inline CREATE TABLE sprawl', () => {
    const entries = Object.keys(CONVERTED_STORES).map((rel) => ({
      path: rel,
      content: fs.readFileSync(path.join(ROOT, rel), 'utf8'),
    }));
    const audit = auditInlineDdlSprawl(entries);
    assert.equal(audit.status, 'PASSED', JSON.stringify(audit.sprawlSites));
    assert.deepEqual(audit.sprawlSites, []);
    assert.equal(audit.scannedCount, entries.length);
  });

  it('control: auditInlineDdlSprawl blocks a planted inline CREATE TABLE in db/init', () => {
    const planted = auditInlineDdlSprawl([
      { path: 'website/app/api/db/init/route.ts', content: 'await sql`CREATE TABLE IF NOT EXISTS leaked_table (id INT)`;\n' },
    ]);
    assert.equal(planted.status, 'BLOCKED');
    assert.equal(planted.sprawlSites.length, 1);
    assert.equal(planted.sprawlSites[0].table, 'leaked_table');
  });

  it('discoverSchemaMigrations validates website/migrations/schema as PASSED and monotonic', () => {
    const disc = discoverSchemaMigrations(path.join(ROOT, 'website', 'migrations', 'schema'));
    assert.equal(disc.status, 'PASSED', JSON.stringify(disc.violations));
    assert.ok(disc.migrations.length >= 1);
    assert.equal(disc.migrations[0].filename, '0001_baseline.sql');
  });

  it('zero orphaned .sql files exist directly under retired website/migrations/', () => {
    const orphaned = fs.readdirSync(path.join(ROOT, 'website', 'migrations')).filter((f) => f.endsWith('.sql'));
    assert.deepEqual(orphaned, [], `new migrations belong in website/migrations/schema/, not website/migrations/: ${orphaned.join(', ')}`);
  });
});
