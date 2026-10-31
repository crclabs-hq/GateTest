'use strict';

// #17804 rules 1 and 2. Each rule has a control pair: the Tallrig fault shape
// that must fire, and the idiom beside it that must stay quiet. Fixtures are
// the shapes of Tallrig's 2026-10 faults: `CREATE EXTENSION vector` by a
// non-superuser tenant-DB role, a managed database opened to PUBLIC, and a
// nightly pg_dump role that RLS hides every row from.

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

async function scan(files) {
  const root = makeTempDir('gt-pgpriv-');
  for (const [rel, body] of Object.entries(files)) write(root, rel, body);
  const checks = [];
  await new SqlMigrationsModule().run({ addCheck: (name, passed, d = {}) => checks.push({ name, passed, ...d }) }, { projectRoot: root });
  return checks.filter((c) => c.name.startsWith('sql:pg-'));
}
const ids = (cs) => cs.map((c) => c.name.split(':')[1]);

const APP_ROLE = "CREATE ROLE tenant_app LOGIN PASSWORD 'x';\n";
const ENV = 'MIGRATION_DATABASE_URL=postgres://tenant_app:pw@db:5432/app\n';

describe('pg-untrusted-extension', () => {
  it('the generated list carries its source and the PG version', () => {
    assert.match(trusted.source, /postgres\/postgres/);
    assert.match(trusted.postgresVersion, /^\d+\.\d+$/);
    assert.ok(trusted.trusted.includes('pgcrypto') && !trusted.trusted.includes('vector'));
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

const RLS_MIG = { 'migrations/001.sql': 'CREATE TABLE notes (id int, tenant text);\nALTER TABLE notes ENABLE ROW LEVEL SECURITY;\nCREATE POLICY p ON notes USING (true);\n' };
const BACKUP_SH = '#!/bin/bash\nset -eu\npg_dump -Fc -U pgbackup -f /var/backups/app.dump app\n';

describe('pg-rls-dump-role', () => {
  it('FIRES: RLS on, pg_dump role defined without BYPASSRLS (3 days of empty backups)', async () => {
    const cs = await scan({ ...RLS_MIG, 'db/roles.sql': 'CREATE ROLE pgbackup LOGIN;\nGRANT pg_read_all_data TO pgbackup;\n', 'ops/backup.sh': BACKUP_SH });
    assert.deepStrictEqual(ids(cs), ['pg-rls-dump-role']);
    assert.strictEqual(cs[0].file, 'ops/backup.sh');
    assert.match(cs[0].message, /zero rows/);
  });

  it('FIRES: the role is the unit User= of the service that runs the script', async () => {
    const cs = await scan({
      ...RLS_MIG, 'db/roles.sql': 'CREATE ROLE pgbackup LOGIN;\n',
      'ops/backup': '#!/bin/bash\npg_dump -Fc app > /tmp/app.dump\n',
      'ops/backup.service': '[Service]\nUser=pgbackup\nExecStart=/usr/local/sbin/backup\n',
    });
    assert.deepStrictEqual(ids(cs), ['pg-rls-dump-role']);
    assert.match(cs[0].message, /systemd User=/);
  });

  it('QUIET: BYPASSRLS, superuser, or table owner without FORCE', async () => {
    assert.deepStrictEqual(await scan({ ...RLS_MIG, 'db/roles.sql': 'CREATE ROLE pgbackup LOGIN BYPASSRLS;\n', 'ops/backup.sh': BACKUP_SH }), []);
    assert.deepStrictEqual(await scan({ ...RLS_MIG, 'db/roles.sql': 'CREATE ROLE pgbackup LOGIN;\nALTER ROLE pgbackup BYPASSRLS;\n', 'ops/backup.sh': BACKUP_SH }), []);
    assert.deepStrictEqual(await scan({ ...RLS_MIG, 'ops/backup.sh': BACKUP_SH.replace('pgbackup', 'postgres') }), []);
    assert.deepStrictEqual(await scan({ ...RLS_MIG, 'db/roles.sql': 'CREATE ROLE pgbackup LOGIN;\nALTER TABLE notes OWNER TO pgbackup;\n', 'ops/backup.sh': BACKUP_SH }), []);
  });

  it('FIRES: an owner is still subject to FORCE ROW LEVEL SECURITY', async () => {
    const force = { 'migrations/001.sql': `${RLS_MIG['migrations/001.sql']}ALTER TABLE notes FORCE ROW LEVEL SECURITY;\n` };
    const cs = await scan({ ...force, 'db/roles.sql': 'CREATE ROLE pgbackup LOGIN;\nALTER TABLE notes OWNER TO pgbackup;\n', 'ops/backup.sh': BACKUP_SH });
    assert.deepStrictEqual(ids(cs), ['pg-rls-dump-role']);
  });

  it('NOT CHECKED (never clean): role unresolved, or never defined in the repo', async () => {
    const a = await scan({ ...RLS_MIG, 'ops/backup.sh': '#!/bin/bash\npg_dump -Fc app > /tmp/a.dump\n' });
    assert.deepStrictEqual(ids(a), ['pg-rls-dump-role-unchecked']);
    const b = await scan({ ...RLS_MIG, 'ops/backup.sh': BACKUP_SH });
    assert.deepStrictEqual(ids(b), ['pg-rls-dump-role-unchecked']);
    assert.match(b[0].message, /^NOT CHECKED/);
    assert.strictEqual(b[0].severity, 'info');
  });

  it('QUIET: BYPASSRLS after a quoted PASSWORD literal (the option list is not cut at the quote)', async () => {
    const dump = { 'ops/backup.sh': BACKUP_SH.replace('pgbackup', 'backup') };
    assert.deepStrictEqual(await scan({ ...RLS_MIG, ...dump, 'db/roles.sql': "CREATE ROLE backup LOGIN PASSWORD 'x' BYPASSRLS;\n" }), []);
    assert.deepStrictEqual(await scan({ ...RLS_MIG, ...dump, 'db/roles.sql': "CREATE ROLE backup LOGIN;\nALTER ROLE backup WITH PASSWORD 'x' BYPASSRLS;\n" }), []);
  });

  it('QUIET: pg_dump in prose is not a dump (echo string, trailing YAML comment)', async () => {
    const roles = { 'db/roles.sql': 'CREATE ROLE pgbackup LOGIN;\n' };
    assert.deepStrictEqual(await scan({ ...RLS_MIG, ...roles, 'ops/notes.sh': '#!/bin/bash\necho "nightly pg_dump -U pgbackup runs at 3am"\n' }), []);
    assert.deepStrictEqual(await scan({ ...RLS_MIG, ...roles, '.ci/job.yml': 'steps:\n  - run: echo done # pg_dump -U pgbackup is on the box\n' }), []);
  });

  it('FIRES still: pg_dump in command position behind sudo, ExecStart= and a YAML run: key', async () => {
    const roles = { 'db/roles.sql': 'CREATE ROLE pgbackup LOGIN;\n' };
    for (const [rel, body] of [
      ['ops/a.sh', '#!/bin/bash\nsudo -u pgbackup pg_dump -U pgbackup app > /tmp/a\n'],
      ['ops/b.service', '[Service]\nExecStart=/usr/bin/pg_dump -U pgbackup app\n'],
      ['.ci/c.yml', 'steps:\n  - run: pg_dump -U pgbackup app > a.sql\n'],
    ]) assert.deepStrictEqual(ids(await scan({ ...RLS_MIG, ...roles, [rel]: body })), ['pg-rls-dump-role'], rel);
  });

  it('QUIET: no row-level security in the migrations, or a commented pg_dump', async () => {
    assert.deepStrictEqual(await scan({ 'migrations/001.sql': 'CREATE TABLE t (id int);\n', 'db/roles.sql': 'CREATE ROLE pgbackup LOGIN;\n', 'ops/backup.sh': BACKUP_SH }), []);
    assert.deepStrictEqual(await scan({ ...RLS_MIG, 'db/roles.sql': 'CREATE ROLE pgbackup LOGIN;\n', 'ops/backup.sh': '#!/bin/bash\n# pg_dump -U pgbackup app\necho hi\n' }), []);
  });
});
