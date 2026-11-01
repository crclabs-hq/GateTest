'use strict';

// #17804 pg-rls-dump-role (redesigned) and SQL-in-code. Fixtures p1..p3 are
// the Tallrig lead's reproductions against real PG16 (tests/fixtures/pg-recall).
// pg_dump ERRORS on a role without BYPASSRLS; the hazard is the script that
// ignores that exit status. Each case has its control.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SqlMigrationsModule = require('../src/modules/sql-migrations');

const FIX = path.join(__dirname, 'fixtures', 'pg-recall');

function write(root, rel, body) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
}
async function scanRoot(root) {
  const checks = [];
  await new SqlMigrationsModule().run({ addCheck: (name, passed, d = {}) => checks.push({ name, passed, ...d }) }, { projectRoot: root });
  return checks.filter((c) => c.name.startsWith('sql:pg-'));
}
async function scanFix(dir, overrides = {}) {
  const root = makeTempDir('gt-pgbk-');
  fs.cpSync(path.join(FIX, dir), root, { recursive: true });
  for (const [rel, body] of Object.entries(overrides)) write(root, rel, body);
  return scanRoot(root);
}
async function scan(files) {
  const root = makeTempDir('gt-pgbk-');
  for (const [rel, body] of Object.entries(files)) write(root, rel, body);
  return scanRoot(root);
}
const ids = (cs) => cs.map((c) => c.name.split(':')[1]);

const RLS = { 'migrations/001.sql': 'CREATE TABLE t(id int);\nALTER TABLE t ENABLE ROW LEVEL SECURITY;\n' };
const NO_BYPASS = { 'migrations/002_roles.sql': 'CREATE ROLE backup LOGIN;\n' };

describe('pg-rls-dump-role: the Tallrig lead fixtures', () => {
  it('p1 QUIET: backup role has BYPASSRLS after a quoted PASSWORD', async () => {
    assert.deepStrictEqual(await scanFix('p1'), []);
  });
  it('p2 QUIET: --schema-only dump needs no BYPASSRLS', async () => {
    assert.deepStrictEqual(await scanFix('p2'), []);
  });
  it('p3 NOT CHECKED: pg_dump through "$BACKUP_DATABASE_URL"; the unit User=backup does not decide the role', async () => {
    const cs = await scanFix('p3');
    assert.deepStrictEqual(ids(cs), ['pg-rls-dump-role-unchecked']);
    assert.match(cs[0].message, /^NOT CHECKED/);
    assert.strictEqual(cs[0].severity, 'info');
  });
});

describe('pg-rls-dump-role: the exit status is what matters', () => {
  it('FIRES (warning): role lacks BYPASSRLS and the script ignores pg_dump\'s status (p1 with the role changed)', async () => {
    const cs = await scanFix('p1', { 'migrations/002_roles.sql': 'CREATE ROLE backup LOGIN;\n' });
    assert.deepStrictEqual(ids(cs), ['pg-rls-dump-role']);
    assert.strictEqual(cs[0].severity, 'warning');
    assert.match(cs[0].message, /ignores pg_dump's exit status/);
    assert.doesNotMatch(cs[0].message, /zero rows/);
  });

  it('control: the same role with the status CHECKED (set -e, ||, if, $?) is silent: the failure is loud', async () => {
    for (const script of [
      '#!/bin/bash\nset -euo pipefail\npg_dump -U backup db > x.sql\n',
      '#!/bin/bash\npg_dump -U backup db > x.sql || exit 1\n',
      '#!/bin/bash\nif ! pg_dump -U backup db > x.sql; then exit 1; fi\n',
      '#!/bin/bash\npg_dump -U backup db > x.sql\nif [ $? -ne 0 ]; then exit 1; fi\n',
    ]) {
      assert.deepStrictEqual(await scan({ ...RLS, ...NO_BYPASS, 'ops/backup.sh': script }), [], script);
    }
  });

  it('control: a pipe needs pipefail for set -e to see the failure', async () => {
    const piped = (head) => `#!/bin/bash\n${head}pg_dump -U backup db | gzip > x.gz\n`;
    assert.strictEqual((await scan({ ...RLS, ...NO_BYPASS, 'ops/b.sh': piped('set -e\n') }))[0].severity, 'warning');
    assert.deepStrictEqual(await scan({ ...RLS, ...NO_BYPASS, 'ops/b.sh': piped('set -euo pipefail\n') }), []);
  });

  it('QUIET: superuser, owner without FORCE, BYPASSRLS via ALTER ROLE; FIRES again for an owner under FORCE', async () => {
    const sh = { 'ops/b.sh': '#!/bin/bash\npg_dump -U backup db > x.sql\n' };
    assert.deepStrictEqual(await scan({ ...RLS, ...sh, 'migrations/002.sql': 'CREATE ROLE backup LOGIN SUPERUSER;\n' }), []);
    assert.deepStrictEqual(await scan({ ...RLS, ...sh, 'migrations/002.sql': "CREATE ROLE backup LOGIN;\nALTER ROLE backup WITH PASSWORD 'x' BYPASSRLS;\n" }), []);
    assert.deepStrictEqual(await scan({ ...RLS, ...sh, 'migrations/002.sql': 'CREATE ROLE backup LOGIN;\nALTER TABLE t OWNER TO backup;\n' }), []);
    const force = await scan({ 'migrations/001.sql': `${RLS['migrations/001.sql']}ALTER TABLE t FORCE ROW LEVEL SECURITY;\n`, ...sh, 'migrations/002.sql': 'CREATE ROLE backup LOGIN;\nALTER TABLE t OWNER TO backup;\n' });
    assert.deepStrictEqual(ids(force), ['pg-rls-dump-role']);
  });

  it('role precedence: a literal URI user beats -U; User= decides only when the command names no URI', async () => {
    const roles = { 'migrations/002.sql': 'CREATE ROLE backup LOGIN;\nCREATE ROLE dumper LOGIN BYPASSRLS;\n' };
    assert.deepStrictEqual(await scan({ ...RLS, ...roles, 'ops/b.sh': '#!/bin/bash\npg_dump -U backup postgres://dumper@db/app > x.sql\n' }), []);
    const unit = { 'ops/b.service': '[Service]\nUser=backup\nExecStart=/opt/ops/b.sh\n' };
    assert.deepStrictEqual(ids(await scan({ ...RLS, ...roles, ...unit, 'ops/b.sh': '#!/bin/bash\npg_dump app > x.sql\n' })), ['pg-rls-dump-role']);
  });

  it('NOT CHECKED: role never defined in the repo, or no role named at all', async () => {
    const a = await scan({ ...RLS, 'ops/b.sh': '#!/bin/bash\npg_dump -U ghost db > x.sql\n' });
    const b = await scan({ ...RLS, 'ops/b.sh': '#!/bin/bash\npg_dump db > x.sql\n' });
    assert.deepStrictEqual(ids(a), ['pg-rls-dump-role-unchecked']);
    assert.deepStrictEqual(ids(b), ['pg-rls-dump-role-unchecked']);
  });

  it('QUIET: no RLS anywhere, pg_dump only in prose (echo string, trailing comment), or RLS but no pg_dump', async () => {
    assert.deepStrictEqual(await scan({ 'migrations/001.sql': 'CREATE TABLE t(id int);\n', ...NO_BYPASS, 'ops/b.sh': '#!/bin/bash\npg_dump -U backup db > x.sql\n' }), []);
    assert.deepStrictEqual(await scan({ ...RLS, ...NO_BYPASS, 'ops/b.sh': '#!/bin/bash\necho "nightly pg_dump -U backup"\nls # pg_dump -U backup\n' }), []);
    assert.deepStrictEqual(await scan({ ...RLS, ...NO_BYPASS }), []);
  });
});

describe('SQL in application code (one extractor)', () => {
  const CODE_RLS = "export async function setup(db) {\n  await db.query('ALTER TABLE t ENABLE ROW LEVEL SECURITY');\n  await db.query(`CREATE ROLE backup LOGIN PASSWORD 'x'`);\n}\n";

  it('the role index and RLS detection read query() arguments: a TS-defined role without BYPASSRLS fires', async () => {
    const cs = await scan({ 'migrations/001.sql': 'SELECT 1;\n', 'src/setup.ts': CODE_RLS, 'ops/b.sh': '#!/bin/bash\npg_dump -U backup db > x.sql\n' });
    assert.deepStrictEqual(ids(cs), ['pg-rls-dump-role']);
  });

  it('control: the same role declared BYPASSRLS in code is quiet', async () => {
    const code = CODE_RLS.replace("PASSWORD 'x'", "PASSWORD 'x' BYPASSRLS");
    assert.deepStrictEqual(await scan({ 'migrations/001.sql': 'SELECT 1;\n', 'src/setup.ts': code, 'ops/b.sh': '#!/bin/bash\npg_dump -U backup db > x.sql\n' }), []);
  });

  it('QUIET: a throwaway database dropped and recreated by the same name (prisma scripts/record.ts shape); control: another name still fires', async () => {
    const harness = (dropped) => `export async function pool(client) {\n  const dbName = 'x';\n  await client.query(\`DROP DATABASE IF EXISTS \${${dropped}}\`);\n  await client.query(\`CREATE DATABASE \${dbName}\`);\n}\n`;
    assert.deepStrictEqual(await scan({ 'migrations/001.sql': 'SELECT 1;\n', 'scripts/record.ts': harness('dbName') }), []);
    assert.deepStrictEqual(ids(await scan({ 'migrations/001.sql': 'SELECT 1;\n', 'scripts/record.ts': harness('other') })), ['pg-open-connect']);
  });

  it('pg-open-connect from code, paired by the value it names (the database being created)', async () => {
    const create = (tail) => `export async function mk(client, dbN, roleN) {\n  await client.query(\`CREATE DATABASE \${client.escapeIdentifier(dbN)} OWNER x\`);\n${tail}}\n`;
    const open = await scan({ 'migrations/001.sql': 'SELECT 1;\n', 'src/mk.ts': create('') });
    assert.deepStrictEqual(ids(open), ['pg-open-connect']);
    assert.strictEqual(open[0].file, 'src/mk.ts');
    const closed = await scan({ 'migrations/001.sql': 'SELECT 1;\n', 'src/mk.ts': create('  await client.query(`REVOKE ALL ON DATABASE ${client.escapeIdentifier(dbN)} FROM PUBLIC`);\n') });
    assert.deepStrictEqual(closed, []);
    const other = await scan({ 'migrations/001.sql': 'SELECT 1;\n', 'src/mk.ts': create('  await client.query(`REVOKE ALL ON DATABASE ${client.escapeIdentifier(roleN)} FROM PUBLIC`);\n') });
    // a REVOKE in the same file under another name cannot be paired by name: NOT CHECKED, not a warning
    assert.deepStrictEqual(ids(other), ['pg-open-connect-unchecked']);
  });
});

// The Tallrig lead's second adversarial review: copies under fixtures/pg-recall/adv-pg.
describe('adversarial fixtures (backup role, SQL in code)', () => {
  const ADV = path.join(FIX, 'adv-pg');
  const EXPECT = {
    f12_tagged: ['pg-open-connect'], // sql`CREATE DATABASE ${sql(db)}`, no migration tree at all
    f13_concat: ['pg-open-connect'], // 'CREATE DATABASE ' + db
    f16_dump: ['pg-rls-dump-role'],
    f21_pipe: ['pg-rls-dump-role'], // set -e without pipefail does not see a failing pg_dump | gzip
    f22_uri: ['pg-rls-dump-role'], // literal URI user
    f24_echo_then_dump: ['pg-rls-dump-role'], // echo "pg_dump" is prose, PGUSER=backup pg_dump is the command
    i17_dump_sete: [], // set -euo pipefail: failure is loud, nothing to say
    q14_comment: [],
    q15_testfile: [],
    q18_bypass: [],
    q19_schema: [],
    q23_noRLSrepo: [],
    q25_bypass_in_code: [], // BYPASSRLS granted in application code
    u20_unres: ['pg-rls-dump-role-unchecked'],
  };
  for (const [dir, want] of Object.entries(EXPECT)) {
    it(`${dir}: ${want.length ? want.join(',') : 'quiet'}`, async () => {
      assert.deepStrictEqual(ids(await scanRoot(path.join(ADV, dir))), want);
    });
  }
});
