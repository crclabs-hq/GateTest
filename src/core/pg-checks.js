'use strict';

/**
 * Orchestrates the Postgres rules of sqlMigrations (#17804): the migration
 * rules in pg-privileges.js, the backup-role rule in pg-backup-role.js, and
 * the SQL that lives in application code (sql-in-code.js), which feeds the
 * role index, the CONNECT rule and the RLS detection. One walk's file lists in,
 * findings out.
 */

const fs = require('fs');
const { repoRelative } = require('./repo-path');
const { buildTree, flatten } = require('./code-tree');
const { sqlInStatement, hasSqlCallee, detectSqlTags, dbCalleePath } = require('./sql-in-code');
const { pgPrivilegeFindings, buildRoleIndex } = require('./pg-privileges');
const { backupRoleFindings, findRls } = require('./pg-backup-role');

// Cheap pre-filter: parse a source file only if it mentions DDL we care about.
const DDL_HINT_RE = /\b(?:CREATE|ALTER)\s+(?:ROLE|USER|DATABASE|EXTENSION)\b|ROW\s+LEVEL\s+SECURITY|\bREVOKE\b[^;`'"]*\bDATABASE\b|\breadFile(?:Sync)?\s*\(/i;

// Which SQL dialect a database receiver speaks, from the import it was built from. The PostgreSQL rules
// apply to PostgreSQL receivers only; a receiver whose driver cannot be told in a file that mixes drivers
// is NOT CHECKED, never silently skipped and never silently judged.
const PG_MOD_RE = /^(?:pg|postgres|pg-promise|pg-pool|@neondatabase\/serverless|@vercel\/postgres|slonik)(?:\/.*)?$/;
const OTHER_MOD_RE = /^(?:mysql2?|mariadb|bun:sqlite|better-sqlite3|sqlite3?|sql\.js|@libsql\/client)(?:\/.*)?$/;
const IMPORT_RE = /import\s+(?:type\s+)?([\w$]+)?\s*,?\s*(?:\{([^}]*)\}|\*\s+as\s+([\w$]+))?\s*from\s*['"]([^'"]+)['"]|(?:const|let|var)\s+(?:([\w$]+)|\{([^}]*)\})\s*=\s*(?:await\s+)?(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g;
const DECL_RE = /(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:await\s+)?(?:new\s+)?([\w$]+)(?:\.[\w$]+)*\s*\(/g;

function driverOfModule(mod) { return PG_MOD_RE.test(mod) ? 'pg' : OTHER_MOD_RE.test(mod) ? 'other' : null; }

/** { kinds: Set('pg'|'other'), receivers: Map(varName -> 'pg'|'other') } for one file. */
function driversOf(text) {
  const bindings = new Map();
  const kinds = new Set();
  for (const m of text.matchAll(IMPORT_RE)) {
    const mod = m[4] || m[7];
    const kind = driverOfModule(mod);
    if (!kind) continue;
    kinds.add(kind);
    const names = [m[1], m[3], m[5], ...String(m[2] || m[6] || '').split(',').map((x) => x.split(/\s+as\s+/).pop().trim())].filter(Boolean);
    for (const nm of names) bindings.set(nm, kind);
  }
  const receivers = new Map();
  for (const m of text.matchAll(DECL_RE)) if (bindings.has(m[2])) receivers.set(m[1], bindings.get(m[2]));
  for (const [nm, kind] of bindings) if (!receivers.has(nm)) receivers.set(nm, kind);
  return { kinds, receivers };
}

/** 'pg' | 'other' | null for the receiver of the database call in this statement. */
function receiverDriver(path, receivers) {
  const segs = String(path).split('.');
  const root = segs[0] === 'this' && segs.length > 2 ? segs[1] : segs[0];
  return receivers.get(root) || null;
}

const READFILE_ASSIGN_RE = /^(?:const|let|var)\s+([\w$]+)\s*=\s*(?:await\s+)?(?:[\w$]+\.)*readFile(?:Sync)?\s*\(/;

const readSafe = (file) => { try { return fs.readFileSync(file, 'utf-8'); } catch { return null; } };

/**
 * SQL strings in application source: [{ sql, keys, line, rel }].
 * `mask` turns file text into masked lines (BaseModule._maskedLines).
 */
function codeSqlOf(projectRoot, sourceFiles, mask) {
  const out = [];
  for (const file of sourceFiles) {
    const text = readSafe(file);
    if (text === null || !DDL_HINT_RE.test(text)) continue;
    const rel = repoRelative(projectRoot, file);
    const drivers = driversOf(text);
    if (drivers.kinds.has('other') && !drivers.kinds.has('pg')) continue; // another dialect only
    try {
      collectFile(text, rel, drivers, mask, out);
    } catch (err) {
      // Any throw (deep nesting, a pathological file) is THIS file not checked, never a crash of the module.
      (out.failed = out.failed || []).push({ rel, message: err && err.message ? err.message : String(err) });
    }
  }
  return out;
}

function collectFile(text, rel, drivers, mask, out) {
  const raw = text.split(/\r?\n/);
  const flat = flatten(buildTree(mask(text), raw));
  const stmts = flat.filter((n) => n.kind === 'stmt' || n.kind === 'block');
  const tags = detectSqlTags(text);
  const mixed = drivers.kinds.has('pg') && drivers.kinds.has('other');
  for (const st of stmts) {
    const items = sqlInStatement(st.m, st.r, tags);
    if (!items.length) continue;
    if (mixed) {
      const kind = receiverDriver(dbCalleePath(st.m, tags), drivers.receivers);
      if (kind === 'other') continue;
      if (kind === null) { (out.dialectUnchecked = out.dialectUnchecked || []).push({ rel, line: st.line + 1 }); continue; }
    }
    for (const item of items) out.push({ ...item, line: st.line + 1, rel });
  }
  const fileVars = new Set();
  for (const st of stmts) { const rf = READFILE_ASSIGN_RE.exec(st.m); if (rf) fileVars.add(rf[1]); }
  // SQL read from a file at run time (`client.query(readFileSync('x.sql'))`) cannot be read here.
  for (const st of stmts) {
    if (!hasSqlCallee(st.m, tags)) continue;
    const firstArg = /\(\s*([A-Za-z_$][\w$]*)\s*[,)]/.exec(st.m);
    if (/\breadFile(?:Sync)?\s*\(/.test(st.m) || (firstArg && fileVars.has(firstArg[1]))) (out.fromFile = out.fromFile || []).push({ rel, line: st.line + 1 });
  }
}

/**
 * @param {string} projectRoot
 * @param {{migrations:string[], allSql:string[], configs:string[], scripts:string[], units:string[]}} files
 * @param {Array} codeSql from codeSqlOf
 */
function pgFindings(projectRoot, files, codeSql) {
  const out = pgPrivilegeFindings(projectRoot, files, codeSql);
  for (const f of codeSql.dialectUnchecked || []) {
    out.push({
      id: 'pg-dialect-unchecked', severity: 'info', file: f.rel, line: f.line,
      message: 'NOT CHECKED: this file uses a PostgreSQL driver and another SQL driver, and the database receiver of this call cannot be traced to one of them, so the PostgreSQL rules were not applied to it',
      suggestion: 'Build the receiver where it is used (`const pool = new Pool()` from the pg import) so its driver can be read.',
    });
  }
  for (const f of codeSql.failed || []) {
    out.push({
      id: 'pg-code-sql-unchecked', severity: 'info', file: f.rel, line: 1,
      message: `NOT CHECKED: the SQL in this file could not be read (${f.message}); the PostgreSQL rules did not run on it`,
      suggestion: 'The other rules ran on this file; only the SQL-in-code extraction was skipped.',
    });
  }
  for (const f of codeSql.fromFile || []) {
    out.push({
      id: 'pg-sql-file-unchecked', severity: 'info', file: f.rel, line: f.line,
      message: 'NOT CHECKED: this database call runs SQL read from a file at run time; the statements in it (CREATE DATABASE without a REVOKE, an untrusted CREATE EXTENSION) are not read by the Postgres rules',
      suggestion: 'Run the same rules over the .sql file by keeping it in a migrations directory, or inline the DDL.',
    });
  }
  const load = (list) => list.map((f) => ({ rel: repoRelative(projectRoot, f), text: readSafe(f) })).filter((x) => x.text !== null);
  const migrations = load(files.migrations);
  const codeSources = codeSql.map((c) => ({ rel: c.rel, text: c.sql }));
  const rls = findRls([...migrations, ...codeSources]);
  if (!rls) return out;
  const roleIndex = buildRoleIndex([...load(files.allSql).map((x) => x.text), ...codeSql.map((c) => c.sql)]);
  return [...out, ...backupRoleFindings({ rls, scripts: load(files.scripts), units: load(files.units), roleIndex })];
}

module.exports = { pgFindings, codeSqlOf };
