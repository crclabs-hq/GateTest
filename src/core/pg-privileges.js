'use strict';

/**
 * PostgreSQL privilege rules for the sql-migrations module (issue #17804).
 *
 * Two faults GateTest missed on Tallrig in October 2026, each a privilege the
 * migration silently lacked:
 *
 *   pg-untrusted-extension   `CREATE EXTENSION vector` run by a role that is
 *                            not a superuser: "permission denied to create
 *                            extension" on every signup's managed database.
 *   pg-open-connect          `CREATE DATABASE` with no `REVOKE CONNECT ... FROM
 *                            PUBLIC`: every role can open the new database.
 *
 * Every rule answers three ways (Doctrine #1): a finding, silence because the
 * privilege is there, or a NOT CHECKED line when the role cannot be resolved
 * from the repository. A role the repository never defines is NOT CHECKED, not
 * clean. The one definition of "which extensions are trusted" is the generated
 * `pg-trusted-extensions.json`, keyed by PostgreSQL major
 * (scripts/generate-pg-trusted-extensions.js). The role index is shared with
 * the later backup-role rule.
 */

const { blankComments } = require('./migration-history');
const fs = require('fs');
const { repoRelative } = require('./repo-path');
const TRUSTED_DOC = require('./pg-trusted-extensions.json');

// An extension is trusted if ANY supported major marks it so (the repo does not
// say which major it runs, so the rule must not warn where one major allows it).
// plpgsql ships installed in every database and has no contrib control file.
const MAJORS = Object.keys(TRUSTED_DOC.versions);
const TRUSTED = new Set(['plpgsql']);
const BUNDLED_IN = new Map(); // name -> majors where it is bundled but not trusted
for (const major of MAJORS) {
  const v = TRUSTED_DOC.versions[major];
  v.trusted.forEach((n) => TRUSTED.add(n));
  v.bundledNotTrusted.forEach((n) => BUNDLED_IN.set(n, [...(BUNDLED_IN.get(n) || []), major]));
}
const SUPERUSER_NAMES = new Set(['postgres']);

/** SQL with `--` and block comments blanked, same length, same newlines. */
function stripSqlComments(text) {
  return blankComments(text); // one linear pass: the regex form was quadratic on many unterminated `/*`
}

const unquote = (s) => String(s || '').replace(/^["'`]|["'`]$/g, '');
const lineOf = (text, index) => text.slice(0, index).split('\n').length;

// ── role index ──────────────────────────────────────────────────────────────

const ROLE_STMT_RE = /\b(CREATE|ALTER)\s+(?:ROLE|USER)\s+(?:IF\s+NOT\s+EXISTS\s+)?("[^"]+"|[A-Za-z_][\w$]*)([^;]*)/gi;

/**
 * Blank the contents of EVERY single-quoted literal, keeping length and
 * newlines: a PASSWORD 'x SUPERUSER' or COMMENT ON ROLE r IS 'ALTER ROLE r
 * SUPERUSER' must not be read as a role statement, and 'a;b' must not end the
 * option list. (The CONNECT rule reads the unblanked text: a `\gexec` string
 * IS the statement there.)
 */
function blankSqlLiterals(text) {
  return text.replace(/'(?:[^']|'')*'/g, (m) => `'${m.slice(1, -1).replace(/[^\n]/g, ' ')}'`);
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
const CREATE_DB_RE = /\bCREATE\s+DATABASE\s+(?:IF\s+NOT\s+EXISTS\s+)?("[^"]+"|:"?\w+"?|[A-Za-z_][\w$]*)/gi;
const REVOKE_DB_RE = /\bREVOKE\s+(?:ALL(?:\s+PRIVILEGES)?|[A-Z,\s]*\bCONNECT\b[A-Z,\s]*)\s+ON\s+DATABASE\s+([^\s;]+)\s+FROM\s+(?:[\w",\s]*,\s*)?PUBLIC\b/gi;

/** Statements of `text`, each as every match of `re` with its 1-based line. */
function matchesWithLine(text, re) {
  const out = [];
  let m;
  re.lastIndex = 0;
  while ((m = re.exec(text)) !== null) out.push({ m, line: lineOf(text, m.index), index: m.index });
  return out;
}

const RESET_ROLE_RE = /\bRESET\s+(?:ROLE|SESSION\s+AUTHORIZATION)\b|\bSET\s+(?:SESSION\s+)?(?:ROLE|SESSION\s+AUTHORIZATION)\s+(?:NONE|DEFAULT)\b/gi;

/** The role in force at `before`: the LAST of SET ROLE / RESET ROLE in file order, or null. */
function inFileRole(text, before) {
  const events = [];
  for (const { m, index } of matchesWithLine(text, SET_ROLE_RE)) if (index < before && !/^(?:NONE|DEFAULT)$/i.test(m[1])) events.push({ index, role: unquote(m[1]) });
  for (const { index } of matchesWithLine(text, RESET_ROLE_RE)) if (index < before) events.push({ index, role: null });
  events.sort((x, y) => x.index - y.index);
  return events.length ? events[events.length - 1].role : null;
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
    if (TRUSTED.has(name) || ctx.preinstalled.has(name)) continue;
    const bundled = BUNDLED_IN.get(name);
    const kind = bundled ? `a bundled extension PostgreSQL ${bundled.join('/')} does not mark trusted` : 'a third-party extension';
    const role = inFileRole(text, index) || ctx.migrationRole.role;
    const verdict = classifyRole(ctx, role);
    if (verdict === 'superuser') continue;
    if (verdict === 'nonsuperuser') {
      out.push({
        id: 'pg-untrusted-extension', severity: 'warning', line,
        message: `\`CREATE EXTENSION ${name}\` is ${kind} (not on the trusted list of PostgreSQL ${MAJORS.join(' or ')}) and the migration role \`${role}\` is not a superuser: PostgreSQL answers "permission denied to create extension"`,
        suggestion: `Create it once as a superuser (in template1 so every new database inherits it), or run this migration as a superuser role. Trusted list: src/core/pg-trusted-extensions.json.`,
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
const lastIdent = (expr) => (String(expr).match(/[A-Za-z_$][\w$]*/g) || ['?']).pop().toLowerCase();
const CODE_DB_RE = /\bCREATE\s+DATABASE\s+(?:IF\s+NOT\s+EXISTS\s+)?("[^"]+"|(?!IF\b)[A-Za-z_][\w$]*|\$\{[^}]*\}|\?{1,2}|\$\d+)/gi;
/** A database named in SQL-in-code: a literal name, or `$key` for `${expr}` (the value it names). */
const dbKey = (token) => (token.startsWith('${') ? `$${lastIdent(token)}` : unquote(token).toLowerCase());

/**
 * Databases REVOKEd from PUBLIC: literal names, `:var` / `$key` tokens (paired
 * with a CREATE that uses the SAME token), and `unresolved` when a REVOKE names
 * the database in a way that cannot be paired (current_database(), %I, ...).
 * One dynamic REVOKE no longer silences every CREATE DATABASE.
 */
function collectRevokedDatabases(texts, codeSql = []) {
  const names = new Set();
  let unresolved = false;
  const codeKeyedFiles = new Set(); // files where a REVOKE names its database by a value (`${target}`) that may be another function's parameter
  for (const item of codeSql) {
    for (const { m } of matchesWithLine(item.sql, REVOKE_DB_RE)) {
      const key = dbKey(m[1].replace(/''/g, ''));
      // A value-keyed REVOKE (`${name}`) is that FILE's: the same expression in another file is another variable.
      names.add(key.startsWith('$') ? `${item.rel}|${key}` : key);
      if (key.startsWith('$')) codeKeyedFiles.add(item.rel);
    }
  }
  for (const raw of texts) {
    for (const { m } of matchesWithLine(stripSqlComments(raw), REVOKE_DB_RE)) {
      const target = unquote(m[1]).replace(/''/g, '');
      if (/^:/.test(target)) { names.add(`:${target.replace(/^:"?|"$/g, '').toLowerCase()}`); unresolved = true; }
      else if (/^(?:current_database|%|\$|\{|<)/i.test(target)) unresolved = true;
      else names.add(target.toLowerCase());
    }
  }
  return { names, unresolved, codeKeyedFiles };
}

function openConnectUnchecked(name, line, file) {
  return {
    id: 'pg-open-connect-unchecked', severity: 'info', line, ...(file ? { file } : {}),
    message: `NOT CHECKED: \`CREATE DATABASE ${name}\`; a REVOKE ... FROM PUBLIC exists but names its database in a way that cannot be paired with this one (current_database(), a format placeholder)`,
    suggestion: 'REVOKE by the same literal name or the same :variable the CREATE uses.',
  };
}

const DROP_DB_RE = /\bDROP\s+DATABASE\s+(?:IF\s+EXISTS\s+)?("[^"]+"|[A-Za-z_][\w$]*|\$\{[^}]*\})/gi;

/**
 * `DROP DATABASE IF EXISTS x` straight before `CREATE DATABASE x` in the same
 * file is the throwaway-database idiom (a test or recording harness, prisma's
 * scripts/record.ts): the name is dropped and recreated per run, there is no
 * tenant to protect. Evidence is the DROP of the SAME name within 3 lines.
 */
function recreatesThrowawayDatabase(codeSql, item, key) {
  return codeSql.some((o) => o.rel === item.rel && item.line - o.line >= 0 && item.line - o.line <= 3 && o !== item
    && matchesWithLine(o.sql, DROP_DB_RE).some(({ m }) => dbKey(m[1]) === key));
}

/** CREATE DATABASE issued from application code (Tallrig's provisioners), paired by the value it names. */
function openConnectInCode(codeSql, ctx) {
  const out = [];
  for (const item of codeSql) {
    for (const { m } of matchesWithLine(item.sql, CODE_DB_RE)) {
      const key = dbKey(m[1]);
      // MySQL / MariaDB spell identifiers with backticks: not a PostgreSQL database.
      if (/CREATE\s+DATABASE\s+(?:IF\s+NOT\s+EXISTS\s+)?\\?`/i.test(item.sql)) continue;
      if (ctx.revokedDbs.names.has(key.startsWith('$') ? `${item.rel}|${key}` : key)) continue;
      if (recreatesThrowawayDatabase(codeSql, item, key)) continue;
      // A REVOKE in this FILE (another function, another parameter name) cannot be paired by name: NOT CHECKED, not a warning.
      if (ctx.revokedDbs.unresolved || (key.startsWith('$') && ctx.revokedDbs.codeKeyedFiles.has(item.rel))) { out.push(openConnectUnchecked(key, item.line, item.rel)); continue; }
      out.push({
        id: 'pg-open-connect', severity: 'warning', line: item.line, file: item.rel,
        message: `\`CREATE DATABASE ${m[1]}\` runs from code with no \`REVOKE CONNECT ... ON DATABASE\` of the same database from PUBLIC anywhere in the repo: PostgreSQL grants CONNECT to PUBLIC by default, so every role in the cluster can open it`,
        suggestion: 'Run `REVOKE ALL ON DATABASE <db> FROM PUBLIC` straight after the CREATE and GRANT CONNECT only to the owner and the backup role.',
      });
    }
  }
  return out;
}

function openConnectFindings(text, ctx) {
  const out = [];
  for (const { m, line } of matchesWithLine(text, CREATE_DB_RE)) {
    const name = /^:/.test(m[1]) ? `:${m[1].replace(/^:"?|"$/g, '').toLowerCase()}` : unquote(m[1]).toLowerCase();
    if (ctx.revokedDbs.names.has(name)) continue;
    if (ctx.revokedDbs.unresolved) { out.push(openConnectUnchecked(name, line)); continue; }
    out.push({
      id: 'pg-open-connect', severity: 'warning', line,
      message: `\`CREATE DATABASE ${name}\` with no \`REVOKE CONNECT ON DATABASE ${name} FROM PUBLIC\` in the migrations: PostgreSQL grants CONNECT to PUBLIC by default, so every role in the cluster can open this database`,
      suggestion: `Add \`REVOKE CONNECT ON DATABASE ${name} FROM PUBLIC;\` and GRANT CONNECT only to the roles that need it (remember the backup role).`,
    });
  }
  return out;
}

// ── orchestration ───────────────────────────────────────────────────────────

const readSafe = (file) => { try { return fs.readFileSync(file, 'utf-8'); } catch { return null; } };

const CONNECT_TEMPLATE_RE = /^\s*\\(?:c|connect)\s+"?(\w+)"?/i;

/**
 * Extensions the repo's SQL installs into template1 (every database created
 * afterwards inherits them, so a later CREATE EXTENSION is a no-op). Reads the
 * psql `\c template1` context line by line.
 */
function templateExtensions(sqlTexts) {
  const out = new Set();
  for (const raw of sqlTexts) {
    let db = null;
    for (const line of stripSqlComments(raw).split(/\r?\n/)) {
      const c = CONNECT_TEMPLATE_RE.exec(line);
      if (c) db = c[1].toLowerCase();
      EXTENSION_RE.lastIndex = 0;
      const e = EXTENSION_RE.exec(line);
      if (e && db === 'template1') out.add(unquote(e[1]).toLowerCase());
    }
  }
  return out;
}

/**
 * Run the rules. `files` = { migrations: [abs .sql in migration dirs],
 * allSql, configs }. Returns findings with `file`/`line`.
 */
function pgPrivilegeFindings(projectRoot, files, codeSql = []) {
  const load = (list) => list.map((f) => ({ rel: repoRelative(projectRoot, f), text: readSafe(f) })).filter((x) => x.text !== null);
  const migrations = load(files.migrations);
  const allSqlTexts = [...load(files.allSql).map((x) => x.text), ...codeSql.map((x) => x.sql)];
  const ctx = {
    roleIndex: buildRoleIndex(allSqlTexts),
    migrationRole: resolveMigrationRole(load(files.configs)),
    revokedDbs: collectRevokedDatabases(migrations.map((x) => x.text), codeSql),
    preinstalled: templateExtensions(allSqlTexts),
  };
  const out = [];
  for (const mig of migrations) {
    const text = stripSqlComments(mig.text);
    for (const f of [...untrustedExtensionFindings(text, ctx), ...openConnectFindings(text, ctx)]) out.push({ ...f, file: mig.rel });
  }
  out.push(...openConnectInCode(codeSql, ctx));
  return out;
}

module.exports = {
  pgPrivilegeFindings,
  buildRoleIndex,
  isSuperuser,
  matchesWithLine,
  lineOf,
  resolveMigrationRole,
  stripSqlComments,
  blankSqlLiterals,
  CONFIG_EXT_RE,
  TRUSTED_EXTENSIONS: TRUSTED,
};
