'use strict';

// #17804 pg-untrusted-extension and pg-open-connect. Each rule has a control
// pair: the Tallrig fault shape that must fire, and the idiom beside it that
// must stay quiet. Fixtures are the shapes of Tallrig's 2026-10 faults:
// `CREATE EXTENSION vector` by a non-superuser tenant-DB role, and a managed
// database opened to PUBLIC. tests/fixtures/pg-recall/p4 is the Tallrig lead's
// reproduction, kept so the case outlives their session.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SqlMigrationsModule = require('../src/modules/sql-migrations');
const trusted = require('../src/core/pg-trusted-extensions.json');

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

async function scanDir(fixtureDir, overrides = {}) {
  const root = makeTempDir('gt-pgpriv-');
  fs.cpSync(fixtureDir, root, { recursive: true });
  for (const [rel, body] of Object.entries(overrides)) write(root, rel, body);
  return scanRoot(root);
}

async function scan(files) {
  const root = makeTempDir('gt-pgpriv-');
  for (const [rel, body] of Object.entries(files)) write(root, rel, body);
  return scanRoot(root);
}

async function scanRoot(root) {
  const checks = [];
  await new SqlMigrationsModule().run({ addCheck: (name, passed, d = {}) => checks.push({ name, passed, ...d }) }, { projectRoot: root });
  return checks.filter((c) => c.name.startsWith('sql:pg-'));
}
const ids = (cs) => cs.map((c) => c.name.split(':')[1]);

const APP_ROLE = "CREATE ROLE tenant_app LOGIN PASSWORD 'x';\n";
const ENV = 'MIGRATION_DATABASE_URL=postgres://tenant_app:pw@db:5432/app\n';

describe('pg-untrusted-extension', () => {
  it('the generated list is keyed by major and carries its source tag', () => {
    assert.deepStrictEqual(Object.keys(trusted.versions), ['16', '17']);
    for (const v of Object.values(trusted.versions)) {
      assert.match(v.source, /postgres\/postgres\/tree\/REL_\d+_\d+/);
      assert.ok(v.trusted.includes('pgcrypto') && !v.trusted.includes('vector'));
    }
  });

  it('labels per major: adminpack and old_snapshot are bundled-untrusted in 16 only', () => {
    const { versions } = trusted;
    assert.ok(versions['16'].bundledNotTrusted.includes('old_snapshot'));
    assert.ok(!versions['17'].bundledNotTrusted.includes('old_snapshot'));
    assert.ok(versions['16'].bundledNotTrusted.includes('adminpack'));
    assert.ok(!versions['17'].bundledNotTrusted.includes('adminpack'));
  });

  it('messages name the majors, never a point release', async () => {
    const cs = await scan({ '.env.example': ENV, 'db/roles.sql': APP_ROLE, 'migrations/001.sql': 'CREATE EXTENSION old_snapshot;\nCREATE EXTENSION vector;\n' });
    assert.strictEqual(cs.length, 2);
    assert.match(cs[0].message, /PostgreSQL 16 does not mark trusted/);
    assert.match(cs[1].message, /third-party/);
    for (const c of cs) assert.doesNotMatch(c.message, /\d+\.\d+/);
  });

  it('the Tallrig lead fixture p4 (vector + tenant_a): warns, and CREATE DATABASE has no REVOKE', async () => {
    const cs = await scanDir(path.join(__dirname, 'fixtures', 'pg-recall', 'p4'));
    assert.deepStrictEqual(ids(cs).sort(), ['pg-open-connect', 'pg-untrusted-extension']);
  });

  it('QUIET: the repo installs the extension in template1, or runs the migration as a superuser (p4 variants)', async () => {
    const p4 = path.join(__dirname, 'fixtures', 'pg-recall', 'p4');
    const withTemplate = await scanDir(p4, { 'db/init.sql': '\\c template1\nCREATE EXTENSION IF NOT EXISTS vector;\n' });
    assert.deepStrictEqual(ids(withTemplate), ['pg-open-connect']);
    const superuser = await scanDir(p4, { 'migrations/000_roles.sql': 'CREATE ROLE app LOGIN SUPERUSER;\n' });
    assert.deepStrictEqual(ids(superuser), ['pg-open-connect']);
    // control: an extension created in template1 does not excuse a DIFFERENT extension
    const other = await scanDir(p4, { 'db/init.sql': '\\c template1\nCREATE EXTENSION IF NOT EXISTS postgis;\n' });
    assert.ok(ids(other).includes('pg-untrusted-extension'));
  });

  it('QUIET: PASSWORD literal then SUPERUSER does not lose the attribute (quoted option list)', async () => {
    const cs = await scan({ '.env.example': ENV, 'db/roles.sql': "CREATE ROLE tenant_app LOGIN PASSWORD 'x' SUPERUSER;\n", 'migrations/001.sql': 'CREATE EXTENSION vector;\n' });
    assert.deepStrictEqual(cs, []);
  });

  it('FIRES: CREATE EXTENSION vector, migration role is a defined non-superuser', async () => {
    const cs = await scan({ '.env.example': ENV, 'db/roles.sql': APP_ROLE, 'migrations/001.sql': 'CREATE EXTENSION IF NOT EXISTS vector;\n' });
    assert.deepStrictEqual(ids(cs), ['pg-untrusted-extension']);
    assert.strictEqual(cs[0].severity, 'warning');
    assert.match(cs[0].message, /tenant_app/);
  });

  it('FIRES on a SET ROLE inside the migration, and on a bundled but untrusted extension', async () => {
    const cs = await scan({ 'db/roles.sql': APP_ROLE, 'migrations/001.sql': 'SET ROLE tenant_app;\nCREATE EXTENSION pg_stat_statements;\n' });
    assert.deepStrictEqual(ids(cs), ['pg-untrusted-extension']);
    assert.match(cs[0].message, /bundled extension/);
  });

  it('QUIET: trusted extensions (pgcrypto, uuid-ossp) with the same non-superuser role', async () => {
    const cs = await scan({
      '.env.example': ENV, 'db/roles.sql': APP_ROLE,
      'migrations/001.sql': 'CREATE EXTENSION IF NOT EXISTS pgcrypto;\nCREATE EXTENSION IF NOT EXISTS "uuid-ossp";\nCREATE EXTENSION plpgsql;\n',
    });
    assert.deepStrictEqual(cs, []);
  });

  it('QUIET: untrusted extension but the migration role is a superuser', async () => {
    const cs = await scan({ '.env.example': 'MIGRATION_DATABASE_URL=postgres://postgres:pw@db/app\n', 'migrations/001.sql': 'CREATE EXTENSION vector;\n' });
    assert.deepStrictEqual(cs, []);
    const cs2 = await scan({ '.env.example': ENV, 'db/roles.sql': 'CREATE ROLE tenant_app SUPERUSER LOGIN;\n', 'migrations/001.sql': 'CREATE EXTENSION vector;\n' });
    assert.deepStrictEqual(cs2, []);
  });

  it('NOT CHECKED (never clean): the migration role cannot be resolved', async () => {
    const cs = await scan({ 'migrations/001.sql': 'CREATE EXTENSION vector;\n' });
    assert.deepStrictEqual(ids(cs), ['pg-untrusted-extension-unchecked']);
    assert.strictEqual(cs[0].severity, 'info');
    assert.match(cs[0].message, /^NOT CHECKED/);
  });

  it('a commented-out CREATE EXTENSION is not a statement', async () => {
    const cs = await scan({ 'migrations/001.sql': '-- CREATE EXTENSION vector;\n/* CREATE EXTENSION postgis; */\nSELECT 1;\n' });
    assert.deepStrictEqual(cs, []);
  });
});

describe('pg-open-connect', () => {
  it('FIRES: CREATE DATABASE with no REVOKE CONNECT ... FROM PUBLIC (the gexec shape)', async () => {
    const cs = await scan({ 'migrations/001.sql': "SELECT 'CREATE DATABASE vapron OWNER vapron ENCODING ''UTF8''' WHERE true\\gexec\n" });
    assert.deepStrictEqual(ids(cs), ['pg-open-connect']);
    assert.match(cs[0].message, /vapron/);
  });

  it('QUIET: REVOKE CONNECT ... FROM PUBLIC, REVOKE ALL, or one in a later migration', async () => {
    for (const revoke of ['REVOKE CONNECT ON DATABASE tenant FROM PUBLIC;', 'REVOKE ALL ON DATABASE "tenant" FROM PUBLIC;']) {
      assert.deepStrictEqual(await scan({ 'migrations/001.sql': `CREATE DATABASE tenant;\n${revoke}\n` }), []);
    }
    assert.deepStrictEqual(await scan({ 'migrations/001.sql': 'CREATE DATABASE tenant;\n', 'migrations/002.sql': 'REVOKE CONNECT ON DATABASE tenant FROM PUBLIC;\n' }), []);
  });

  it('FIRES: a REVOKE for a different database does not cover this one', async () => {
    const cs = await scan({ 'migrations/001.sql': 'CREATE DATABASE tenant;\nREVOKE CONNECT ON DATABASE other FROM PUBLIC;\n' });
    assert.deepStrictEqual(ids(cs), ['pg-open-connect']);
  });
});

// The Tallrig lead's second adversarial review (39 fixtures; the migration ones
// here, copied so they outlive that session). Name prefix: f fires, q quiet, u unresolved.
describe('adversarial fixtures (tests/fixtures/pg-recall/adv-pg)', () => {
  const ADV = path.join(__dirname, 'fixtures', 'pg-recall', 'adv-pg');
  const EXPECT = {
    f3_reset: ['pg-untrusted-extension'], // SET ROLE postgres ... RESET ROLE; postgis is no longer superuser
    f4_plain: ['pg-untrusted-extension'],
    f5_pwlit: ['pg-untrusted-extension'], // PASSWORD 'x SUPERUSER y' is a literal, not an attribute
    f7_commentlit: ['pg-untrusted-extension'], // COMMENT ON ROLE ... IS 'ALTER ROLE r SUPERUSER' is prose
    f9_opendb: ['pg-open-connect'],
    f11_dynmask: ['pg-open-connect-unchecked'], // REVOKE ... :dbname must not silence CREATE DATABASE reports
    q1_template1: [],
    q2_setrole: [], // SET ROLE postgres; CREATE EXTENSION; RESET ROLE
    q6_pwsemi: [], // PASSWORD 'a;b' SUPERUSER keeps SUPERUSER
    q10_revoked: [],
    u8_unres: ['pg-untrusted-extension-unchecked'],
  };
  for (const [dir, want] of Object.entries(EXPECT)) {
    it(`${dir}: ${want.length ? want.join(',') : 'quiet'}`, async () => {
      assert.deepStrictEqual(ids(await scanDir(path.join(ADV, dir))), want);
    });
  }

  it('REVOKE by the same :variable the CREATE uses is paired', async () => {
    const cs = await scan({ 'migrations/001.sql': 'CREATE DATABASE :dbname;\nREVOKE CONNECT ON DATABASE :dbname FROM PUBLIC;\n' });
    assert.deepStrictEqual(cs, []);
  });
});
