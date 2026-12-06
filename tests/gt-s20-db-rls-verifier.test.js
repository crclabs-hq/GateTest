'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  TENANT_OWNED_TABLES,
  VIOLATION_IDS,
  verifyDatabaseRolePosture,
  verifyTransactionTenantScoping,
  generateForceRlsSql,
} = require('../src/core/db-rls-verifier');

function hardenedTableRows(overrides = {}) {
  return TENANT_OWNED_TABLES.map((table) => ({
    tablename: table,
    relrowsecurity: true,
    relforcerowsecurity: true,
    policies: [`${table}_tenant_isolation`],
    ...(overrides[table] || {}),
  }));
}

function hardenedPosture(overrides = {}) {
  return {
    roleInfo: { rolname: 'gatetest_app', rolbypassrls: false, rolsuper: false },
    schemaPrivileges: { schema: 'public', hasCreate: false, hasUsage: true },
    tableRlsRows: hardenedTableRows(),
    ...overrides,
  };
}

describe('GT-S.20 / GT-F.124: verifyDatabaseRolePosture', () => {
  it('Control 1 (quiet): hardened app role, no CREATE on public, and FORCE RLS + policies passes', () => {
    const res = verifyDatabaseRolePosture(hardenedPosture());
    assert.equal(res.status, 'passed');
    assert.equal(res.checkedTables, TENANT_OWNED_TABLES.length);
    assert.deepEqual(res.violations, []);

    const arrayPrivRes = verifyDatabaseRolePosture(hardenedPosture({
      schemaPrivileges: [
        { schema_name: 'public', privilege_type: 'USAGE', granted: true },
        { schema_name: 'public', privilege_type: 'CREATE', granted: false },
      ],
    }));
    assert.equal(arrayPrivRes.status, 'passed');
    assert.deepEqual(arrayPrivRes.violations, []);
  });

  it('Control 2 (positive): flags BYPASSRLS, SUPERUSER, and CREATE on schema public', () => {
    const res = verifyDatabaseRolePosture(hardenedPosture({
      roleInfo: { rolname: 'gatetest_app', rolbypassrls: true, rolsuper: true },
      schemaPrivileges: { public: { privileges: ['USAGE', 'CREATE'] } },
    }));
    assert.equal(res.status, 'blocked');
    const ids = res.violations.map((v) => v.id);
    assert.ok(ids.includes(VIOLATION_IDS.APP_ROLE_BYPASSRLS));
    assert.ok(ids.includes(VIOLATION_IDS.APP_ROLE_SUPERUSER));
    assert.ok(ids.includes(VIOLATION_IDS.APP_ROLE_SCHEMA_CREATE));
    assert.equal(res.violations.length, 3);
  });

  it('Control 2 (positive): flags table missing FORCE RLS, missing active policy, or absent row', () => {
    const rows = hardenedTableRows({
      scans: { relrowsecurity: true, relforcerowsecurity: false },
      api_keys: { relrowsecurity: true, relforcerowsecurity: true, policies: [] },
    }).filter((r) => r.tablename !== 'watches');

    const res = verifyDatabaseRolePosture(hardenedPosture({ tableRlsRows: rows }));
    assert.equal(res.status, 'blocked');
    assert.equal(res.violations.length, 3);
    assert.ok(res.violations.every((v) => v.id === VIOLATION_IDS.TABLE_MISSING_FORCE_RLS));
    assert.deepEqual(
      res.violations.map((v) => v.target).sort(),
      ['public.api_keys', 'public.scans', 'public.watches'],
    );
  });

  it('Control 4 (honesty): missing or unreadable role/schema/table metadata returns not_checked', () => {
    assert.equal(verifyDatabaseRolePosture(null).status, 'not_checked');
    assert.equal(verifyDatabaseRolePosture(hardenedPosture({ roleInfo: null })).status, 'not_checked');
    assert.equal(verifyDatabaseRolePosture(hardenedPosture({ roleInfo: { rolname: 'app' } })).status, 'not_checked');
    assert.equal(verifyDatabaseRolePosture(hardenedPosture({ schemaPrivileges: null })).status, 'not_checked');
    assert.equal(verifyDatabaseRolePosture(hardenedPosture({ schemaPrivileges: [] })).status, 'not_checked');
    assert.equal(verifyDatabaseRolePosture(hardenedPosture({ tableRlsRows: [] })).status, 'not_checked');

    const unreadableFlag = verifyDatabaseRolePosture(hardenedPosture({
      tableRlsRows: hardenedTableRows({ scans: { relforcerowsecurity: null } }),
    }));
    assert.equal(unreadableFlag.status, 'not_checked');
    assert.ok(unreadableFlag.missingMetadata.includes('tableRlsRows.scans'));
  });
});

describe('GT-S.20 / GT-F.124: verifyTransactionTenantScoping', () => {
  it('Control 3 (quiet): accepts SET LOCAL and set_config(..., true) and ignores comments / UPDATE SET', () => {
    const res = verifyTransactionTenantScoping([
      'BEGIN; SET LOCAL app.tenant_id = $1; SELECT * FROM public.scans; COMMIT;',
      "SELECT set_config('app.tenant_id', $1, true);",
      "SELECT set_config('app.tenant_id', coalesce($1, ''), true::boolean);",
      '-- SET app.tenant_id = $1\n/* SET SESSION app.tenant_id = $1 */\nSELECT 1;',
      'UPDATE public.scans SET tenant_id = $1 WHERE id = $2;',
      "SET statement_timeout = '30s';",
    ]);
    assert.equal(res.status, 'passed');
    assert.equal(res.checkedStatements, 6);
    assert.equal(res.scopedStatements, 3);
    assert.deepEqual(res.violations, []);
  });

  it('Control 3 (positive): flags pooled-session SET, SET SESSION, and set_config(..., false/dynamic)', () => {
    const res = verifyTransactionTenantScoping([
      { sql: 'SET app.tenant_id = $1;', file: 'store.js', line: 12 },
      { sql: "SET SESSION app.tenant_id TO 'tenant-a';", file: 'store.js', line: 24 },
      { sql: "SELECT set_config('app.tenant_id', $1, false);", file: 'store.js', line: 36 },
      { sql: "SELECT set_config('app.tenant_id', $1, $2);", file: 'store.js', line: 48 },
    ]);
    assert.equal(res.status, 'blocked');
    assert.equal(res.violations.length, 4);
    assert.ok(res.violations.every((v) => v.id === VIOLATION_IDS.SESSION_SCOPED_TENANT_SET));
    assert.deepEqual(res.violations.map((v) => v.target), ['store.js:12', 'store.js:24', 'store.js:36', 'store.js:48']);
  });

  it('Control 4 (honesty): missing or empty SQL input returns not_checked', () => {
    assert.equal(verifyTransactionTenantScoping(null).status, 'not_checked');
    assert.equal(verifyTransactionTenantScoping([]).status, 'not_checked');
    assert.equal(verifyTransactionTenantScoping(['   ']).status, 'not_checked');
  });

  it('real SQL check: infra/postgres/gatetest-scan-role.sql keeps narrow grants and has zero tenant-scope violations', () => {
    const scanRoleSql = fs.readFileSync(path.join(__dirname, '..', 'infra', 'postgres', 'gatetest-scan-role.sql'), 'utf8');
    assert.match(scanRoleSql, /NOSUPERUSER[\s\S]*NOBYPASSRLS/);
    assert.match(scanRoleSql, /REVOKE CREATE ON SCHEMA public FROM "gatetest-scan";/);
    const res = verifyTransactionTenantScoping(scanRoleSql);
    assert.equal(res.status, 'passed');
    assert.deepEqual(res.violations, []);
  });
});

describe('GT-S.20 / GT-F.124: generateForceRlsSql', () => {
  it('generates deterministic idempotent ENABLE + FORCE RLS SQL for all canonical tenant tables', () => {
    const sqlA = generateForceRlsSql();
    const sqlB = generateForceRlsSql([...TENANT_OWNED_TABLES, 'scans']);
    assert.equal(sqlA, sqlB);
    for (const table of TENANT_OWNED_TABLES) {
      assert.ok(sqlA.includes(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`), `missing ENABLE for ${table}`);
      assert.ok(sqlA.includes(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`), `missing FORCE for ${table}`);
    }
  });

  it('rejects invalid or unsafe identifiers fail-closed', () => {
    assert.throws(() => generateForceRlsSql([]), TypeError);
    assert.throws(() => generateForceRlsSql(['scans; DROP TABLE scans']), TypeError);
    assert.throws(() => generateForceRlsSql(['scans'], { schema: 'public; --' }), TypeError);
  });
});
