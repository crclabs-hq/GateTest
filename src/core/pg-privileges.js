'use strict';

/**
 * PostgreSQL privilege rules for the sql-migrations module (issue #17804).
 *
 * Three faults GateTest missed on Tallrig in October 2026, each a privilege
 * the migration or the backup silently lacked:
 *
 *   pg-untrusted-extension   `CREATE EXTENSION vector` run by a role that is
 *                            not a superuser: "permission denied to create
 *                            extension" on every signup's managed database.
 *   pg-open-connect          `CREATE DATABASE` with no `REVOKE CONNECT ... FROM
 *                            PUBLIC`: every role can open the new database.
 *   pg-rls-dump-role         Row-level security is on, and the role that runs
 *                            `pg_dump` neither bypasses it nor owns the tables:
 *                            the dump contains zero rows and nothing fails.
 *
 * Every rule answers three ways (Doctrine #1): a finding, silence because the
 * privilege is there, or a NOT CHECKED line when the role cannot be resolved
 * from the repository. A role the repository never defines is NOT CHECKED, not
 * clean. The one definition of "which extensions are trusted" is the generated
 * `pg-trusted-extensions.json` (scripts/generate-pg-trusted-extensions.js).
 */

const fs = require('fs');
const path = require('path');
const { repoRelative } = require('./repo-path');
const TRUSTED_DOC = require('./pg-trusted-extensions.json');

// plpgsql ships installed in every database; it has no contrib control file.
const TRUSTED = new Set([...TRUSTED_DOC.trusted, 'plpgsql']);
const BUNDLED = new Set([...TRUSTED_DOC.trusted, ...TRUSTED_DOC.bundledNotTrusted]);
const SUPERUSER_NAMES = new Set(['postgres']);

/** SQL with `--` and block comments blanked, same length, same newlines. */
function stripSqlComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/--[^\n]*/g, (m) => ' '.repeat(m.length));
}

const unquote = (s) => String(s || '').replace(/^["'`]|["'`]$/g, '');
const lineOf = (text, index) => text.slice(0, index).split('\n').length;

// ── role index ──────────────────────────────────────────────────────────────

const ROLE_STMT_RE = /\b(CREATE|ALTER)\s+(?:ROLE|USER)\s+(?:IF\s+NOT\s+EXISTS\s+)?("[^"]+"|[A-Za-z_][\w$]*)([^;]*)/gi;

/**
 * Blank the contents of single-quoted literals (a PASSWORD 'x' must not end
 * the option list), keeping length and newlines. A literal that itself holds a
 * role statement (`SELECT 'CREATE ROLE x BYPASSRLS' \gexec`) is kept: that
 * statement is real SQL.
 */
function blankSqlLiterals(text) {
  return text.replace(/'(?:[^']|'')*'/g, (m) => (/^'\s*(?:CREATE|ALTER)\b/i.test(m) ? m : `'${m.slice(1, -1).replace(/[^\n]/g, ' ')}'`));
}
const OWNER_RE = /\bALTER\s+(?:TABLE|VIEW|MATERIALIZED\s+VIEW)\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?[^;]*?\bOWNER\s+TO\s+("[^"]+"|[A-Za-z_][\w$]*)/gi;

/**
 * What the repository's own SQL says about each role: SUPERUSER / BYPASSRLS
 * attributes (a plain CREATE ROLE is NOSUPERUSER NOBYPASSRLS by default) and
 * the roles named in `ALTER TABLE ... OWNER TO`.
 */
function buildRoleIndex(sqlTexts) {
  const roles = new Map();
  const owners = new Set();
  const get = (name) => {
    const key = unquote(name).toLowerCase();
    if (!roles.has(key)) roles.set(key, { defined: false, superuser: false, bypassrls: false });
    return roles.get(key);
  };
  for (const raw of sqlTexts) {
    const text = blankSqlLiterals(stripSqlComments(raw));
    let m;
    ROLE_STMT_RE.lastIndex = 0;
    while ((m = ROLE_STMT_RE.exec(text)) !== null) {
      const role = get(m[2]);
      if (m[1].toUpperCase() === 'CREATE') role.defined = true;
      const opts = m[3];
      if (/\bNOSUPERUSER\b/i.test(opts)) role.superuser = false;
      else if (/\bSUPERUSER\b/i.test(opts)) role.superuser = true;
      if (/\bNOBYPASSRLS\b/i.test(opts)) role.bypassrls = false;
      else if (/\bBYPASSRLS\b/i.test(opts)) role.bypassrls = true;
    }
    OWNER_RE.lastIndex = 0;
    while ((m = OWNER_RE.exec(text)) !== null) owners.add(unquote(m[1]).toLowerCase());
  }
  return { roles, owners };
}

function isSuperuser(index, role) {
  const key = role.toLowerCase();
  return SUPERUSER_NAMES.has(key) || Boolean(index.roles.get(key) && index.roles.get(key).superuser);
}

// ── rule 1: untrusted extension; rule 1b: open CONNECT ──────────────────────

const EXTENSION_RE = /\bCREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?("[^"]+"|[A-Za-z_][\w$-]*)/gi;
const SET_ROLE_RE = /\bSET\s+(?:SESSION\s+)?(?:ROLE|SESSION\s+AUTHORIZATION)\s+("[^"]+"|'[^']+'|[A-Za-z_][\w$]*)/gi;
const CREATE_DB_RE = /\bCREATE\s+DATABASE\s+(?:IF\s+NOT\s+EXISTS\s+)?("[^"]+"|[A-Za-z_][\w$]*)/gi;
const REVOKE_DB_RE = /\bREVOKE\s+(?:ALL(?:\s+PRIVILEGES)?|[A-Z,\s]*\bCONNECT\b[A-Z,\s]*)\s+ON\s+DATABASE\s+([^\s;]+)\s+FROM\s+(?:[\w",\s]*,\s*)?PUBLIC\b/gi;

/** Statements of `text`, each as every match of `re` with its 1-based line. */
function matchesWithLine(text, re) {
  const out = [];
  let m;
  re.lastIndex = 0;
  while ((m = re.exec(text)) !== null) out.push({ m, line: lineOf(text, m.index), index: m.index });
  return out;
}

/** The role a `SET ROLE` earlier in the same file switched to, or null. */
function inFileRole(text, before) {
  let role = null;
  for (const { m, index } of matchesWithLine(text, SET_ROLE_RE)) {
    if (index < before) role = unquote(m[1]);
  }
  return /\bRESET\s+ROLE\b/i.test(text.slice(0, before)) && !role ? null : role;
}

const CONN_USER_RE = /postgres(?:ql)?:\/\/([^:@/\s'"${}]+)[:@]/gi;
const CONFIG_EXT_RE = /(?:^|\/)(?:\.env[\w.-]*|docker-compose[\w.-]*\.ya?ml|flyway\.(?:conf|toml)|package\.json|Makefile)$/i;

/**
 * The role migrations connect as, read from the repository's own config: a
 * `postgres://user@` URL on a MIGRATE / FLYWAY / DATABASE_URL line, a
 * `flyway.user`. Returns { role, source } only when exactly ONE role is
 * named; a docker `POSTGRES_USER` is a superuser by the image's contract.
 * Several candidates, or none, resolve to null (NOT CHECKED).
 */
function resolveMigrationRole(configTexts) {
  const found = new Map();
  let dockerSuper = null;
  for (const { rel, text } of configTexts) {
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*#/.test(line)) continue;
      const docker = /\bPOSTGRES_USER\s*[:=]\s*["']?([\w.-]+)/.exec(line);
      if (docker && !/\$\{?\w/.test(docker[1])) dockerSuper = docker[1];
      const fly = /\bflyway\.user\s*=\s*(\S+)/i.exec(line);
      if (fly) found.set(fly[1], rel);
      if (!/MIGRAT|FLYWAY|DATABASE_URL/i.test(line)) continue;
      CONN_USER_RE.lastIndex = 0;
      let u;
      while ((u = CONN_USER_RE.exec(line)) !== null) found.set(u[1], rel);
    }
  }
  if (found.size !== 1) return { role: null, dockerSuper };
  const [role, source] = [...found.entries()][0];
  return { role, source, dockerSuper };
}

/**
 * Rule 1 for one file. `ctx` = { roleIndex, migrationRole, revokedDbs }.
 * Returns findings: { id, severity, line, message, suggestion }.
 */
function untrustedExtensionFindings(text, ctx) {
  const out = [];
  for (const { m, line, index } of matchesWithLine(text, EXTENSION_RE)) {
    const name = unquote(m[1]).toLowerCase();
    if (TRUSTED.has(name)) continue;
    const kind = BUNDLED.has(name) ? 'a bundled extension PostgreSQL does not mark trusted' : 'a third-party extension';
    const role = inFileRole(text, index) || ctx.migrationRole.role;
    const verdict = classifyRole(ctx, role);
    if (verdict === 'superuser') continue;
    if (verdict === 'nonsuperuser') {
      out.push({
        id: 'pg-untrusted-extension', severity: 'warning', line,
        message: `\`CREATE EXTENSION ${name}\` is ${kind} (not in PostgreSQL ${TRUSTED_DOC.postgresVersion}'s trusted list) and the migration role \`${role}\` is not a superuser: PostgreSQL answers "permission denied to create extension"`,
        suggestion: `Create it once as a superuser (in template1 so every new database inherits it), or run this migration as a superuser role. Trusted list: src/core/pg-trusted-extensions.json (${TRUSTED_DOC.source}).`,
      });
    } else {
      out.push({
        id: 'pg-untrusted-extension-unchecked', severity: 'info', line,
        message: `NOT CHECKED: \`CREATE EXTENSION ${name}\` is ${kind}; it needs a superuser, and the role this migration runs as ${role ? `(\`${role}\`) is not defined in the repository` : 'cannot be resolved from the repository'}`,
        suggestion: 'Name the migration role in config (a MIGRATION_DATABASE_URL, flyway.user, or SET ROLE) and define it with CREATE ROLE so the privilege can be checked.',
      });
    }
  }
  return out;
}

function classifyRole(ctx, role) {
  if (!role) return 'unknown';
  if (isSuperuser(ctx.roleIndex, role)) return 'superuser';
  if (ctx.migrationRole.dockerSuper && ctx.migrationRole.dockerSuper.toLowerCase() === role.toLowerCase()) return 'superuser';
  const known = ctx.roleIndex.roles.get(role.toLowerCase());
  return known && known.defined ? 'nonsuperuser' : 'unknown';
}

/** Databases revoked from PUBLIC anywhere in the migrations (names, or a dynamic marker). */
function collectRevokedDatabases(texts) {
  const names = new Set();
  let dynamic = false;
  for (const raw of texts) {
    for (const { m } of matchesWithLine(stripSqlComments(raw), REVOKE_DB_RE)) {
      const target = unquote(m[1]).replace(/''/g, '');
      if (/^(?:current_database|:|%|\$|\{|<)/i.test(target)) dynamic = true;
      else names.add(target.toLowerCase());
    }
  }
  return { names, dynamic };
}

function openConnectFindings(text, ctx) {
  const out = [];
  for (const { m, line } of matchesWithLine(text, CREATE_DB_RE)) {
    const name = unquote(m[1]).toLowerCase();
    if (ctx.revokedDbs.names.has(name) || ctx.revokedDbs.dynamic) continue;
    out.push({
      id: 'pg-open-connect', severity: 'warning', line,
      message: `\`CREATE DATABASE ${name}\` with no \`REVOKE CONNECT ON DATABASE ${name} FROM PUBLIC\` in the migrations: PostgreSQL grants CONNECT to PUBLIC by default, so every role in the cluster can open this database`,
      suggestion: `Add \`REVOKE CONNECT ON DATABASE ${name} FROM PUBLIC;\` and GRANT CONNECT only to the roles that need it (remember the backup role).`,
    });
  }
  return out;
}

// ── rule 2: RLS + the pg_dump role ──────────────────────────────────────────

const RLS_RE = /\b(?:ENABLE|FORCE)\s+ROW\s+LEVEL\s+SECURITY\b|\bCREATE\s+POLICY\b/i;
const FORCE_RLS_RE = /\bFORCE\s+ROW\s+LEVEL\s+SECURITY\b/i;
// pg_dump as a COMMAND: the line start, a pipeline/list separator or `$(`, a
// systemd ExecStart=, or a YAML run:/command: key, then optional sudo/env
// wrappers and VAR=value prefixes. Tested on a line with quoted text and
// trailing comments blanked, so `echo "pg_dump"` and `# pg_dump` are prose.
const DUMP_RE = /(?:(?:^|[;&|(`]|\$\()\s*|^\s*(?:-\s+)?(?:run|command|script|cmd)\s*:\s*|^\s*ExecStart\s*=\s*-?\s*)(?:(?:sudo|exec|env|time|nice|command)(?:\s+-\S+(?:\s+[\w.-]+)?)*\s+|[A-Za-z_]\w*=\S*\s+)*(?:\S*\/)?pg_dump(?:all)?\b/;

/** A shell/YAML/unit line with quoted text and trailing comments blanked. */
function maskShellLine(line) {
  const blanked = line.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (m) => `${m[0]}${' '.repeat(m.length - 2)}${m[0]}`);
  return blanked.replace(/(^|\s)#.*$/, '$1');
}

/** First RLS statement across the migration texts: { file, line } or null. */
function findRls(migrations) {
  for (const { rel, text } of migrations) {
    const stripped = stripSqlComments(text);
    const m = RLS_RE.exec(stripped);
    if (m) return { file: rel, line: lineOf(stripped, m.index), force: migrations.some((x) => FORCE_RLS_RE.test(stripSqlComments(x.text))) };
  }
  return null;
}

const DUMP_USER_RES = [
  /pg_dump(?:all)?\b[^\n]*?(?:\s-U\s*|\s--username[=\s])["']?([\w.-]+)/,
  /postgres(?:ql)?:\/\/([^:@/\s'"${}]+)[:@][^\n]*\bpg_dump|pg_dump(?:all)?\b[^\n]*postgres(?:ql)?:\/\/([^:@/\s'"${}]+)[:@]/,
  /\bPGUSER=["']?([\w.-]+)/,
  /pg_dump(?:all)?\b[^\n]*\s--role[=\s]["']?([\w.-]+)/,
];

/** The role a pg_dump runs as in this file, with the evidence; null when unresolved. */
function dumpRoleIn(text, unitUser) {
  for (const re of DUMP_USER_RES) {
    const m = re.exec(text);
    const name = m && (m[1] || m[2]);
    if (name && !/^\$/.test(name)) return { role: name, how: 'named on the command line or in PGUSER' };
  }
  if (unitUser) return { role: unitUser, how: `systemd User= (peer authentication maps the OS user to the role)` };
  return null;
}

/** `User=` of a unit whose ExecStart names this script's basename, or null. */
function unitUserFor(scriptRel, units) {
  const base = path.basename(scriptRel);
  for (const u of units) {
    if (!new RegExp(`ExecStart\\s*=[^\\n]*${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(u.text)) continue;
    const user = /^\s*User\s*=\s*(\S+)/m.exec(u.text);
    if (user) return user[1];
  }
  return null;
}

function dumpRoleVerdict(roleInfo, rls, roleIndex) {
  const role = roleInfo.role;
  const known = roleIndex.roles.get(role.toLowerCase());
  if (isSuperuser(roleIndex, role) || (known && known.bypassrls)) return 'ok';
  const owns = roleIndex.owners.has(role.toLowerCase());
  if (owns && !rls.force) return 'ok';
  if (known && known.defined) return 'fail';
  if (owns && rls.force) return 'fail';
  return 'unknown';
}

/**
 * Rule 2 over the dump scripts. `dumpFiles` = [{ rel, text }], `units` =
 * systemd unit texts. Returns findings with `file`.
 */
function rlsDumpRoleFindings({ rls, dumpFiles, units, roleIndex }) {
  const out = [];
  for (const f of dumpFiles) {
    const lines = f.text.split(/\r?\n/);
    const at = lines.findIndex((l) => DUMP_RE.test(maskShellLine(l)));
    if (at < 0) continue;
    const roleInfo = dumpRoleIn(f.text, unitUserFor(f.rel, units) || (/^\s*User\s*=\s*(\S+)/m.exec(f.text) || [])[1]);
    const where = `${rls.file}:${rls.line}`;
    if (!roleInfo) {
      out.push({ id: 'pg-rls-dump-role-unchecked', file: f.rel, severity: 'info', line: at + 1, message: `NOT CHECKED: the migrations enable row-level security (${where}) and this script runs pg_dump, but the role it runs as cannot be resolved (no -U, PGUSER, connection URL, or unit User=)`, suggestion: 'Pass the role explicitly (`pg_dump -U backup_role`) so GateTest can verify it has BYPASSRLS.' });
      continue;
    }
    const verdict = dumpRoleVerdict(roleInfo, rls, roleIndex);
    if (verdict === 'ok') continue;
    if (verdict === 'unknown') {
      out.push({ id: 'pg-rls-dump-role-unchecked', file: f.rel, severity: 'info', line: at + 1, message: `NOT CHECKED: the migrations enable row-level security (${where}) and pg_dump runs as \`${roleInfo.role}\`, but the repository never defines that role, so BYPASSRLS cannot be read`, suggestion: 'Define the role in a migration or provisioning SQL (`CREATE ROLE ... BYPASSRLS`) so it can be checked.' });
      continue;
    }
    out.push({
      id: 'pg-rls-dump-role', file: f.rel, severity: 'error', line: at + 1,
      message: `\`pg_dump\` runs as \`${roleInfo.role}\` (${roleInfo.how}) but the migrations enable row-level security (${where}) and that role has no BYPASSRLS, is not a superuser${rls.force ? ', and FORCE ROW LEVEL SECURITY applies even to table owners' : ' and does not own the tables'}: PostgreSQL silently returns zero rows, so the backup is empty and nothing fails`,
      suggestion: `\`ALTER ROLE ${roleInfo.role} BYPASSRLS;\` (or dump as a superuser). Then restore a dump and count rows to prove it.`,
    });
  }
  return out;
}

// ── orchestration ───────────────────────────────────────────────────────────

const readSafe = (file) => { try { return fs.readFileSync(file, 'utf-8'); } catch { return null; } };

/**
 * Run the three rules. `files` = { migrations: [abs .sql in migration dirs],
 * allSql, scripts, units, configs }. Returns findings with `file`/`line`.
 */
function pgPrivilegeFindings(projectRoot, files) {
  const load = (list) => list.map((f) => ({ rel: repoRelative(projectRoot, f), text: readSafe(f) })).filter((x) => x.text !== null);
  const migrations = load(files.migrations);
  const roleIndex = buildRoleIndex(load(files.allSql).map((x) => x.text));
  const ctx = {
    roleIndex,
    migrationRole: resolveMigrationRole(load(files.configs)),
    revokedDbs: collectRevokedDatabases(migrations.map((x) => x.text)),
  };
  const out = [];
  for (const mig of migrations) {
    const text = stripSqlComments(mig.text);
    for (const f of [...untrustedExtensionFindings(text, ctx), ...openConnectFindings(text, ctx)]) out.push({ ...f, file: mig.rel });
  }
  const rls = findRls(migrations);
  if (rls) out.push(...rlsDumpRoleFindings({ rls, dumpFiles: load(files.scripts), units: load(files.units), roleIndex }));
  return out;
}

module.exports = {
  pgPrivilegeFindings,
  buildRoleIndex,
  resolveMigrationRole,
  stripSqlComments,
  CONFIG_EXT_RE,
  TRUSTED_EXTENSIONS: TRUSTED,
};
