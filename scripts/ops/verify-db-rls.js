#!/usr/bin/env node
'use strict';

/**
 * verify-db-rls — live PostgreSQL role & FORCE RLS verifier CLI (GT-S.20 / GT-F.124).
 *
 * Queries PostgreSQL system catalogs (`pg_roles`, `has_schema_privilege`,
 * `pg_class`, `pg_policy`) for the target application role and tenant tables,
 * then evaluates the posture with `src/core/db-rls-verifier.js`.
 *
 *   DATABASE_URL=postgresql://... node scripts/ops/verify-db-rls.js
 *   DATABASE_URL=postgresql://... node scripts/ops/verify-db-rls.js --role gatetest_app --json
 *   DATABASE_URL=postgresql://... node scripts/ops/verify-db-rls.js --role gatetest_app --out rls-report.json
 *
 * Exit 0 PASSED · 1 BLOCKED · 2 NOT CHECKED.
 * The connection string is read from DATABASE_URL in the environment only.
 */

const fs = require('node:fs');
const {
  TENANT_OWNED_TABLES,
  verifyDatabaseRolePosture,
  verifyTransactionTenantScoping,
} = require('../../src/core/db-rls-verifier');
const { createSql, closePools } = require('../../website/app/lib/db-driver');

const EXIT = Object.freeze({ PASSED: 0, BLOCKED: 1, NOT_CHECKED: 2 });
const MIGRATOR_VIOLATION_IDS = Object.freeze({
  MIGRATOR_NOT_DISTINCT: 'db-rls:migrator-role-not-distinct',
  MIGRATOR_SUPERUSER: 'db-rls:migrator-role-superuser',
  MIGRATOR_OVERPRIVILEGED: 'db-rls:migrator-role-overprivileged',
  MIGRATOR_REPLICATION: 'db-rls:migrator-role-replication',
  MIGRATOR_BYPASSRLS: 'db-rls:migrator-role-bypassrls',
  MIGRATOR_MISSING_SCHEMA_CREATE: 'db-rls:migrator-role-missing-schema-create',
  APP_MEMBER_OF_MIGRATOR: 'db-rls:app-role-member-of-migrator',
});
const PG_IDENT_RE = /^[a-z_][a-z0-9_-]*$/i;

function parseArgs(argv) {
  const opts = {
    role: null,
    migratorRole: null,
    schema: 'public',
    tables: [...TENANT_OWNED_TABLES],
    sqlFiles: [],
    json: false,
    out: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      i += 1;
      return v;
    };
    if (a === '--role') opts.role = next().trim();
    else if (a === '--migrator-role') opts.migratorRole = next().trim();
    else if (a === '--schema') opts.schema = next().trim();
    else if (a === '--tables') {
      opts.tables = next().split(',').map((t) => t.trim()).filter(Boolean);
    } else if (a === '--sql') opts.sqlFiles.push(next());
    else if (a === '--out') opts.out = next();
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (opts.role !== null && !PG_IDENT_RE.test(opts.role)) throw new Error(`invalid --role identifier: "${opts.role}"`);
  if (opts.migratorRole !== null && !PG_IDENT_RE.test(opts.migratorRole)) {
    throw new Error(`invalid --migrator-role identifier: "${opts.migratorRole}"`);
  }
  if (!PG_IDENT_RE.test(opts.schema)) throw new Error(`invalid --schema identifier: "${opts.schema}"`);
  if (!opts.tables.length || opts.tables.some((t) => !PG_IDENT_RE.test(t))) {
    throw new Error('--tables must be a non-empty comma-separated list of PostgreSQL table names');
  }
  return opts;
}

function normalizePolicyList(raw) {
  if (Array.isArray(raw)) return raw.map((p) => String(p)).filter(Boolean);
  if (typeof raw === 'string' && raw.startsWith('{') && raw.endsWith('}')) {
    const inner = raw.slice(1, -1).trim();
    return inner ? inner.split(',').map((s) => s.replace(/^"|"$/g, '').trim()).filter(Boolean) : [];
  }
  return [];
}

async function collectDatabasePosture(sql, opts = {}) {
  const schemaName = String(opts.schema || 'public');
  const tables = Array.isArray(opts.tables) && opts.tables.length ? opts.tables : [...TENANT_OWNED_TABLES];
  let roleName = opts.role || null;
  if (!roleName) {
    const [cur] = await sql.query('SELECT current_user::text AS rolname', []);
    roleName = cur && cur.rolname ? String(cur.rolname) : null;
  }
  if (!roleName) return { roleName: null, schemaName, tables, roleInfo: null, schemaPrivileges: null, tableRlsRows: [] };

  const roleRows = await sql.query(
    'SELECT rolname, rolbypassrls, rolsuper FROM pg_catalog.pg_roles WHERE rolname = $1',
    [roleName],
  );
  const roleInfo = roleRows[0]
    ? { rolname: String(roleRows[0].rolname), rolbypassrls: Boolean(roleRows[0].rolbypassrls), rolsuper: Boolean(roleRows[0].rolsuper) }
    : null;

  let schemaPrivileges = null;
  if (roleInfo) {
    const nsRows = await sql.query('SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname = $1', [schemaName]);
    if (nsRows.length > 0) {
      const [priv] = await sql.query(
        "SELECT has_schema_privilege($1, $2, 'CREATE') AS has_create, has_schema_privilege($1, $2, 'USAGE') AS has_usage",
        [roleName, schemaName],
      );
      if (priv) {
        schemaPrivileges = { schema: schemaName, hasCreate: Boolean(priv.has_create), hasUsage: Boolean(priv.has_usage) };
      }
    }
  }

  const rlsRows = await sql.query(
    `SELECT
       c.relname AS tablename,
       c.relrowsecurity,
       c.relforcerowsecurity,
       COALESCE(
         ARRAY_AGG(p.polname ORDER BY p.polname) FILTER (WHERE p.polname IS NOT NULL),
         ARRAY[]::text[]
       ) AS policies
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_catalog.pg_policy p ON p.polrelid = c.oid
     WHERE n.nspname = $1
       AND c.relkind IN ('r', 'p')
       AND c.relname = ANY($2::text[])
     GROUP BY c.relname, c.relrowsecurity, c.relforcerowsecurity
     ORDER BY c.relname`,
    [schemaName, tables],
  );
  const tableRlsRows = rlsRows.map((r) => ({
    tablename: String(r.tablename),
    relrowsecurity: typeof r.relrowsecurity === 'boolean' ? r.relrowsecurity : null,
    relforcerowsecurity: typeof r.relforcerowsecurity === 'boolean' ? r.relforcerowsecurity : null,
    policies: normalizePolicyList(r.policies),
  }));

  return { roleName, schemaName, tables, roleInfo, schemaPrivileges, tableRlsRows };
}

function checkSqlFiles(sqlFiles) {
  if (!Array.isArray(sqlFiles) || !sqlFiles.length) return null;
  const inputs = sqlFiles.map((file) => ({ file, sql: fs.readFileSync(file, 'utf8') }));
  return verifyTransactionTenantScoping(inputs);
}

async function verifyMigratorRolePosture(sql, migratorRole, appRole, schemaName, opts = {}) {
  const notChecked = (reason) => ({ status: 'not_checked', reason, violations: [], posture: null });
  const roleRows = await sql.query(
    'SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = $1',
    [migratorRole],
  );
  if (!roleRows[0]) return notChecked(`Migrator role "${migratorRole}" does not exist in pg_roles`);
  const r = roleRows[0];
  const nsRows = await sql.query('SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname = $1', [schemaName]);
  if (!nsRows.length) return notChecked(`Schema "${schemaName}" does not exist in pg_namespace`);
  const [priv] = await sql.query(
    "SELECT has_schema_privilege($1, $2, 'CREATE') AS has_create, has_schema_privilege($1, $2, 'USAGE') AS has_usage",
    [migratorRole, schemaName],
  );
  const distinct = !appRole || appRole !== migratorRole;
  let appIsMember = false;
  if (appRole && distinct && opts.appRoleExists !== false) {
    const [mem] = await sql.query("SELECT pg_has_role($1, $2, 'MEMBER') AS is_member", [appRole, migratorRole]);
    appIsMember = Boolean(mem && mem.is_member);
  }
  const posture = {
    rolname: String(r.rolname),
    rolsuper: Boolean(r.rolsuper),
    rolcreatedb: Boolean(r.rolcreatedb),
    rolcreaterole: Boolean(r.rolcreaterole),
    rolreplication: Boolean(r.rolreplication),
    rolbypassrls: Boolean(r.rolbypassrls),
    hasCreate: Boolean(priv && priv.has_create),
    hasUsage: Boolean(priv && priv.has_usage),
    appIsMember,
  };
  const violations = [];
  const add = (id, target, message) => violations.push({ id, severity: 'high', target, message });
  if (!distinct) add(MIGRATOR_VIOLATION_IDS.MIGRATOR_NOT_DISTINCT, migratorRole, `Migrator role "${migratorRole}" must be distinct from app role "${appRole}".`);
  if (posture.rolsuper) add(MIGRATOR_VIOLATION_IDS.MIGRATOR_SUPERUSER, migratorRole, `Migrator role "${migratorRole}" must have NOSUPERUSER.`);
  if (posture.rolcreatedb || posture.rolcreaterole) add(MIGRATOR_VIOLATION_IDS.MIGRATOR_OVERPRIVILEGED, migratorRole, `Migrator role "${migratorRole}" must have NOCREATEDB and NOCREATEROLE.`);
  if (posture.rolreplication) add(MIGRATOR_VIOLATION_IDS.MIGRATOR_REPLICATION, migratorRole, `Migrator role "${migratorRole}" must have NOREPLICATION.`);
  if (posture.rolbypassrls) add(MIGRATOR_VIOLATION_IDS.MIGRATOR_BYPASSRLS, migratorRole, `Migrator role "${migratorRole}" must have NOBYPASSRLS.`);
  if (!posture.hasCreate || !posture.hasUsage) add(MIGRATOR_VIOLATION_IDS.MIGRATOR_MISSING_SCHEMA_CREATE, `${migratorRole}@${schemaName}`, `Migrator role "${migratorRole}" requires USAGE and CREATE on schema "${schemaName}".`);
  if (appIsMember) add(MIGRATOR_VIOLATION_IDS.APP_MEMBER_OF_MIGRATOR, `${appRole}->${migratorRole}`, `App role "${appRole}" must not be a member of migrator role "${migratorRole}".`);
  return { status: violations.length ? 'blocked' : 'passed', reason: null, violations, posture };
}

async function verifyLiveDatabaseRls(opts = {}, env = process.env, deps = {}) {
  const url = env.DATABASE_URL;
  if (!url) {
    return {
      status: 'not_checked',
      exitCode: EXIT.NOT_CHECKED,
      reason: 'DATABASE_URL is not set',
      roleName: opts.role || null,
      migratorRole: opts.migratorRole || null,
      schemaName: opts.schema || 'public',
      schemaPrivileges: null,
      migratorPosture: null,
      checkedTables: 0,
      violations: [],
      sqlCheck: null,
    };
  }
  const makeSql = deps.createSql || createSql;
  const close = deps.closePools || (deps.createSql ? async () => {} : closePools);
  try {
    const sql = makeSql(url, {}, env);
    const posture = await collectDatabasePosture(sql, opts);
    const verdict = verifyDatabaseRolePosture({
      roleInfo: posture.roleInfo,
      schemaPrivileges: posture.schemaPrivileges,
      tableRlsRows: posture.tableRlsRows,
      tables: posture.tables,
      schemaName: posture.schemaName,
    });
    const migratorCheck = opts.migratorRole
      ? await verifyMigratorRolePosture(sql, opts.migratorRole, verdict.roleName || posture.roleName, posture.schemaName, { appRoleExists: Boolean(posture.roleInfo) })
      : null;
    const sqlCheck = checkSqlFiles(opts.sqlFiles || []);
    const allViolations = [
      ...(verdict.violations || []),
      ...(migratorCheck ? migratorCheck.violations || [] : []),
      ...(sqlCheck ? sqlCheck.violations || [] : []),
    ];
    let status = verdict.status;
    let reason = verdict.reason || null;
    if (migratorCheck && migratorCheck.status === 'not_checked' && status !== 'blocked') {
      status = 'not_checked';
      reason = reason || migratorCheck.reason;
    }
    if (sqlCheck && sqlCheck.status === 'not_checked' && status !== 'blocked') {
      status = 'not_checked';
      reason = reason || sqlCheck.reason;
    }
    if (allViolations.length > 0) status = 'blocked';
    const exitCode = status === 'passed' ? EXIT.PASSED : (status === 'blocked' ? EXIT.BLOCKED : EXIT.NOT_CHECKED);
    return {
      status,
      exitCode,
      reason,
      roleName: verdict.roleName || posture.roleName,
      migratorRole: opts.migratorRole || null,
      schemaName: posture.schemaName,
      schemaPrivileges: posture.schemaPrivileges,
      migratorPosture: migratorCheck ? migratorCheck.posture : null,
      checkedTables: verdict.checkedTables || 0,
      violations: allViolations,
      sqlCheck,
    };
  } catch (err) {
    return {
      status: 'not_checked',
      exitCode: EXIT.NOT_CHECKED,
      reason: err && err.message ? err.message : String(err),
      roleName: opts.role || null,
      migratorRole: opts.migratorRole || null,
      schemaName: opts.schema || 'public',
      schemaPrivileges: null,
      migratorPosture: null,
      checkedTables: 0,
      violations: [],
      sqlCheck: null,
    };
  } finally {
    try { await close(); } catch { /* error-ok — teardown must not mask the verdict */ }
  }
}

function formatReport(report) {
  const tag = String(report.status || 'not_checked').toUpperCase().replace('_', ' ');
  const lines = [`verify-db-rls ${tag}: role=${report.roleName || 'unknown'} schema=${report.schemaName || 'public'} checkedTables=${report.checkedTables || 0} violations=${(report.violations || []).length}`];
  if (report.reason) lines.push(`  reason: ${report.reason}`);
  for (const v of report.violations || []) lines.push(`  - [${v.id}] ${v.target}: ${v.message}`);
  return lines.join('\n');
}

async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    return { exitCode: EXIT.NOT_CHECKED, output: `verify-db-rls NOT CHECKED: ${err.message}`, report: null };
  }
  if (opts.help) {
    return {
      exitCode: EXIT.PASSED,
      output: 'usage: DATABASE_URL=... verify-db-rls [--role <name>] [--migrator-role <name>] [--schema <name>] [--tables <t1,t2>] [--sql <file>] [--json] [--out <file>]\nexit 0 PASSED · 1 BLOCKED · 2 NOT CHECKED',
      report: null,
    };
  }
  const report = await verifyLiveDatabaseRls(opts, env, deps);
  if (opts.out) fs.writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`);
  return { exitCode: report.exitCode, output: opts.json ? JSON.stringify(report, null, 2) : formatReport(report), report };
}

if (require.main === module) {
  main().then(({ exitCode, output }) => {
    process.stdout.write(`${output}\n`);
    process.exit(exitCode);
  });
}

module.exports = {
  EXIT,
  MIGRATOR_VIOLATION_IDS,
  parseArgs,
  collectDatabasePosture,
  verifyMigratorRolePosture,
  verifyLiveDatabaseRls,
  formatReport,
  main,
};
