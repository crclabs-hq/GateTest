'use strict';

/**
 * The pre-migration snapshot (ADR-003 stage 3, section 8 step 3).
 *
 * takeSnapshot() runs `pg_dump -Fc` of the database, proves the file with
 * `pg_restore --list` (which must list at least one entry), and keeps the newest
 * `keep` dumps. The connection string is turned into PG* environment variables for
 * the child processes, so no credential is ever on a command line (visible in `ps`)
 * or in a log line: every message here names the host and database only.
 *
 * Before dumping it compares pg_dump's major with the server's (`SHOW
 * server_version_num` through the app adapter; the parsers are scripts/migrate/lib/
 * pg-tools.js, the one definition). A pg_dump OLDER than the server cannot dump it:
 *   - on a Neon host (*.neon.tech) the snapshot is a point-in-time restore point
 *     instead (now() and the WAL LSN, in <ts>_<from>_to_<to>.neon-pitr.json): Neon
 *     restores any point inside the project's history window, so it is an honest
 *     snapshot, valid only as long as that retention holds;
 *   - on any other host the snapshot is refused, naming both majors.
 * A Neon pooled host (`-pooler`) is dumped through its direct endpoint.
 *
 * Three states, never a quiet success: { ok: true, kind, path } or
 * { ok: false, code, reason } with code 'no_url' | 'pg_dump_missing' | 'dump_failed'
 * | 'rls_partial_dump_refused' | 'verify_failed' | 'version_unknown' | 'version_mismatch'.
 * When the dumping role is NOBYPASSRLS and any non-system table enforces RLS for it,
 * takeSnapshot inspects role GUCs and pg_policies first: it passes --enable-row-security
 * only when every RLS-enforced table has a PERMISSIVE SELECT/ALL policy that guarantees
 * an unscoped full-table read and no RESTRICTIVE SELECT/ALL policy, and refuses
 * (rls_partial_dump_refused) otherwise rather than writing a silent partial dump.
 * The caller (db-migrate.js --snapshot) turns the code into an exit status; the deploy
 * turns that into its own numbered exit.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { POOLER_HOST, directHost, majorOfVersionNum, majorOfToolVersion } = require('../../../../scripts/migrate/lib/pg-tools');

const DUMP_FILE = /^\d{8}T\d{6}Z_\d+_to_\d+\.(dump|neon-pitr\.json)$/;
const NEON_HOST = /\.neon\.tech$/;
const DEFAULT_DUMP_TIMEOUT_S = 900;
const DEFAULT_KEEP = 5;

/** libpq environment for a postgres:// URL (last query param wins, matching pg-connection-string). */
function pgEnvFromUrl(url, base = process.env) {
  let u; let host; let port; let user; let password; let database; let sslmode;
  try {
    u = new URL(url);
    if (!/^postgres(ql)?:$/.test(u.protocol)) return null;
    const q = u.searchParams;
    const last = (k) => { const a = q.getAll(k); return a.length ? a[a.length - 1] : ''; };
    host = (last('host') || decodeURIComponent(u.hostname)).replace(/^\[|\]$/g, '');
    port = last('port') || u.port || '5432';
    user = last('user') || decodeURIComponent(u.username);
    password = last('password') || decodeURIComponent(u.password);
    database = last('dbname') || decodeURIComponent(u.pathname.replace(/^\//, ''));
    sslmode = last('sslmode');
  } catch {
    return null;
  }
  if (!user) { try { user = os.userInfo().username || ''; } catch { /* error-ok: headless container without passwd entry */ } }
  if (!database && user) database = user;
  const env = { ...base };
  for (const k of Object.keys(env)) if (k.startsWith('PG') || k === 'DATABASE_URL') delete env[k];
  const set = (k, v) => { if (v) env[k] = v; };
  set('PGHOST', host);
  set('PGPORT', port);
  set('PGUSER', user);
  set('PGPASSWORD', password);
  set('PGDATABASE', database);
  set('PGSSLMODE', sslmode);
  return env;
}

/** Rebuild a clean option-free URL from `penv` so defaultDb() matches pg_dump's exact target & role. */
function urlFromPgEnv(penv) {
  const rawHost = (penv.PGHOST || 'localhost').replace(/^\[|\]$/g, '');
  const isSock = rawHost.startsWith('/');
  const auth = penv.PGUSER ? `${encodeURIComponent(penv.PGUSER)}${penv.PGPASSWORD ? `:${encodeURIComponent(penv.PGPASSWORD)}` : ''}@` : '';
  const host = isSock ? 'localhost' : rawHost.includes(':') ? `[${rawHost}]` : rawHost;
  const port = !isSock && penv.PGPORT ? `:${encodeURIComponent(penv.PGPORT)}` : '';
  const qs = new URLSearchParams();
  if (isSock) qs.set('host', rawHost);
  if (isSock && penv.PGPORT) qs.set('port', penv.PGPORT);
  if (penv.PGSSLMODE) qs.set('sslmode', penv.PGSSLMODE);
  const q = qs.toString();
  return `postgresql://${auth}${host}${port}/${encodeURIComponent(penv.PGDATABASE || '')}${q ? `?${q}` : ''}`;
}

/** Where a URL points, with no credential, for messages. */
function describeTarget(url) {
  try {
    const u = new URL(url);
    return `${u.searchParams.get('host') || u.hostname}/${u.pathname.replace(/^\//, '')}`;
  } catch {
    return 'the database';
  }
}

const stamp = (now) => now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

function run(cmd, args, env, timeoutMs) {
  return spawnSync(cmd, args, { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs });
}

/** GATETEST_MIGRATE_DUMP_TIMEOUT_S (default 900) in seconds; a bad value falls back to the default. */
function dumpTimeoutS(env) {
  const n = Number(env.GATETEST_MIGRATE_DUMP_TIMEOUT_S);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_DUMP_TIMEOUT_S;
}

const timedOut = (r) => Boolean(r.error && (r.error.code === 'ETIMEDOUT' || r.signal === 'SIGTERM'));

const UNSCOPED_CONJUNCTS = new Set([
  'true',
  "coalesce(current_setting('app.rls_enforce', true), '') <> 'strict'",
  "coalesce(current_setting('app.rls_enforce', true), '') != 'strict'",
  "'strict' <> coalesce(current_setting('app.rls_enforce', true), '')",
  "'strict' != coalesce(current_setting('app.rls_enforce', true), '')",
  "nullif(current_setting('app.tenant_id', true), '') is null",
  "coalesce(current_setting('app.tenant_id', true), '') = ''",
]);

const WORD_LEFT = /[A-Za-z0-9_$.]|\P{ASCII}/u;
const WORD_RIGHT = /[A-Za-z0-9_$]|\P{ASCII}/u;

/** Skip a SQL single-quoted ('...'/E'...'), double-quoted ("..."), or dollar-quoted ($tag$...$tag$) literal. */
function skipSqlLiteral(s, i) {
  const ch = s[i];
  if (ch === "'" || ch === '"') {
    const esc = ch === "'" && i > 0 && (s[i - 1] === 'E' || s[i - 1] === 'e') && (i === 1 || !WORD_RIGHT.test(s[i - 2]));
    for (let j = i + 1; j < s.length; j += 1) {
      if (esc && s[j] === '\\') j += 1;
      else if (s[j] === ch && s[j + 1] === ch) j += 1;
      else if (s[j] === ch) return j;
    }
    return s.length;
  }
  if (ch === '$') {
    const m = s.slice(i).match(/^\$(?:[a-z_][a-z0-9_]*)?\$/i);
    if (m) {
      const end = s.indexOf(m[0], i + m[0].length);
      return end === -1 ? s.length : end + m[0].length - 1;
    }
  }
  return -1;
}

function matchWordAt(s, i, word) {
  const len = word.length;
  if (s.slice(i, i + len).toUpperCase() !== word) return false;
  return (i === 0 || !WORD_LEFT.test(s[i - 1])) && (i + len >= s.length || !WORD_RIGHT.test(s[i + len]));
}

/** Strip balanced outer parentheses, respecting SQL string, identifier, and dollar-quoted literals. */
function stripOuterParens(raw) {
  let s = String(raw || '').trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0; let wrapsWhole = true;
    for (let i = 0; i < s.length; i += 1) {
      const end = skipSqlLiteral(s, i);
      if (end !== -1) { if (end >= s.length) return s; i = end; continue; }
      if (s[i] === '(') depth += 1;
      else if (s[i] === ')') { depth -= 1; if (depth === 0 && i < s.length - 1) { wrapsWhole = false; break; } }
    }
    if (!wrapsWhole || depth !== 0) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

/** Split an SQL boolean expression on a top-level keyword (`OR` or `AND`), respecting literals, parens, and CASE..END. */
function splitTopLevelKeyword(raw, keyword) {
  const s = stripOuterParens(raw);
  const kw = keyword.toUpperCase();
  const len = kw.length;
  const parts = [];
  let depth = 0; let caseDepth = 0; let start = 0;
  for (let i = 0; i < s.length; i += 1) {
    const end = skipSqlLiteral(s, i);
    if (end !== -1) { if (end >= s.length) return []; i = end; continue; }
    if (s[i] === '(') depth += 1;
    else if (s[i] === ')') { depth -= 1; if (depth < 0) return []; }
    else if (matchWordAt(s, i, 'CASE')) { caseDepth += 1; i += 3; }
    else if (matchWordAt(s, i, 'END')) { caseDepth -= 1; if (caseDepth < 0) return []; i += 2; }
    else if (depth === 0 && caseDepth === 0 && i > 0 && i + len < s.length && matchWordAt(s, i, kw)) {
      parts.push(s.slice(start, i).trim());
      start = i + len;
      i += len - 1;
    }
  }
  if (depth !== 0 || caseDepth !== 0) return [];
  parts.push(s.slice(start).trim());
  return parts.length === 1 ? parts : parts.flatMap((p) => splitTopLevelKeyword(p, keyword));
}

const normalizeSqlAtom = (raw) => stripOuterParens(raw).replace(/::text\b/gi, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** True iff `qual` has a top-level OR branch that is unconditionally true when non-strict and unscoped. */
function isUnscopedReadQual(qual) {
  if (typeof qual !== 'string' || !qual.trim()) return false;
  return splitTopLevelKeyword(qual, 'OR').some((disjunct) => {
    const conjuncts = splitTopLevelKeyword(disjunct, 'AND');
    return conjuncts.length > 0 && conjuncts.every((c) => UNSCOPED_CONJUNCTS.has(normalizeSqlAtom(c)));
  });
}

const normalizeTableName = (t) => (typeof t === 'string' ? t : t && t.schemaname && t.tablename ? `${t.schemaname}.${t.tablename}` : '');

const RISKY_PGOPTIONS = /\b(?:app\.(?:rls_enforce|tenant_id)|role|session_authorization|row_security)\b/i;

/** Fail-closed decision on whether pg_dump may safely use --enable-row-security without dropping rows. */
function evaluateRlsDumpPosture(posture) {
  const refuse = (reason) => ({ ok: false, code: 'rls_partial_dump_refused', reason });
  if (!posture || typeof posture !== 'object') return refuse('RLS dump posture is missing; refusing pg_dump rather than risking a partial snapshot');
  const pgOpts = String(posture.pgOptions || '').trim();
  const role = posture.roleName || 'current_user';
  if (posture.expectedRole && posture.roleName && posture.roleName !== posture.expectedRole) {
    return refuse(`refusing pg_dump: inspected role "${posture.roleName}" does not match pg_dump role "${posture.expectedRole}"`);
  }
  if (pgOpts && RISKY_PGOPTIONS.test(pgOpts)) {
    return refuse('refusing pg_dump: PGOPTIONS/?options= sets RLS/role GUCs that diverge from pg_dump');
  }
  if (posture.bypassesRls) return { ok: true, enableRowSecurity: false, forcedTables: [] };
  const forcedTables = Array.isArray(posture.forcedTables) ? posture.forcedTables.map(normalizeTableName).filter(Boolean) : [];
  if (forcedTables.length === 0) return { ok: true, enableRowSecurity: false, forcedTables: [] };
  if (pgOpts) return refuse(`refusing pg_dump --enable-row-security: PGOPTIONS/?options= set across ${forcedTables.length} RLS-enforced table(s)`);
  if (String(posture.rlsEnforce || '').trim().toLowerCase() === 'strict') {
    return refuse(`refusing pg_dump --enable-row-security for NOBYPASSRLS role "${role}": session/role has app.rls_enforce='strict', which would dump 0 rows from ${forcedTables.join(', ')}`);
  }
  if (String(posture.tenantId || '') !== '') {
    return refuse(`refusing pg_dump --enable-row-security for NOBYPASSRLS role "${role}": session/role pins app.tenant_id, which would omit other tenants from ${forcedTables.join(', ')}`);
  }
  for (const cfg of Array.isArray(posture.persistedGucs) ? posture.persistedGucs : []) {
    const eq = String(cfg || '').indexOf('=');
    if (eq === -1) continue;
    const name = String(cfg).slice(0, eq).trim().toLowerCase();
    const val = String(cfg).slice(eq + 1).replace(/^(['"])(.*)\1$/, '$2');
    if (name === 'app.rls_enforce' && val.trim().toLowerCase() === 'strict') {
      return refuse(`refusing pg_dump --enable-row-security for NOBYPASSRLS role "${role}": persisted server/role/database default sets app.rls_enforce='strict'`);
    }
    if (name === 'app.tenant_id' && val !== '') {
      return refuse(`refusing pg_dump --enable-row-security for NOBYPASSRLS role "${role}": persisted server/role/database default pins app.tenant_id`);
    }
  }
  const policies = Array.isArray(posture.policies) ? posture.policies : [];
  for (const table of forcedTables) {
    const readPolicies = policies.filter((p) => p && normalizeTableName(p) === table
      && (String(p.cmd || '').toUpperCase() === 'SELECT' || String(p.cmd || '').toUpperCase() === 'ALL')
      && p.appliesToRole !== false && p.applies_to_role !== false);
    const restrictive = readPolicies.find((p) => String(p.permissive || '').toUpperCase() === 'RESTRICTIVE');
    if (restrictive) {
      return refuse(`refusing pg_dump --enable-row-security for NOBYPASSRLS role "${role}": table ${table} has RESTRICTIVE policy "${restrictive.policyname || 'unknown'}" on ${restrictive.cmd}`);
    }
    if (!readPolicies.some((p) => String(p.permissive || '').toUpperCase() === 'PERMISSIVE' && isUnscopedReadQual(p.qual))) {
      return refuse(`refusing pg_dump --enable-row-security for NOBYPASSRLS role "${role}": table ${table} has no PERMISSIVE SELECT/ALL policy guaranteeing an unscoped full-table read`);
    }
  }
  return { ok: true, enableRowSecurity: true, forcedTables };
}

/** The server facts through the app driver: { versionNum, restorePoint, rlsDumpPosture }. Injected in tests. */
function defaultDb(url, env) {
  const { createSql } = require('../db-driver');
  const sql = createSql(url, {}, env);
  return {
    async serverVersionNum() {
      const rows = await sql.query('SHOW server_version_num', []);
      return Number(rows[0] && (rows[0].server_version_num ?? Object.values(rows[0])[0]));
    },
    async restorePoint() {
      const rows = await sql.query('SELECT pg_catalog.now()::pg_catalog.text AS ts, pg_catalog.pg_current_wal_lsn()::pg_catalog.text AS lsn', []);
      return { ts: String(rows[0].ts), lsn: String(rows[0].lsn) };
    },
    async rlsDumpPosture() {
      const [, [role], [gucRow], forcedTables, policies] = await sql.transaction([
        sql.query("SELECT pg_catalog.set_config('search_path', 'pg_catalog', true)", []),
        sql.query("SELECT rolsuper OR rolbypassrls AS bypasses_rls, current_user AS role_name, COALESCE(pg_catalog.current_setting('app.rls_enforce', true), '') AS rls_enforce, COALESCE(pg_catalog.current_setting('app.tenant_id', true), '') AS tenant_id FROM pg_catalog.pg_roles WHERE rolname = current_user", []),
        sql.query("SELECT COALESCE(pg_catalog.array_agg(cfg), ARRAY[]::pg_catalog.text[]) AS persisted_gucs FROM (SELECT pg_catalog.unnest(s.setconfig) AS cfg FROM pg_catalog.pg_db_role_setting s WHERE s.setrole IN (0, (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)) AND s.setdatabase IN (0, (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())) UNION SELECT name || '=' || COALESCE(reset_val, '') AS cfg FROM pg_catalog.pg_settings WHERE name IN ('app.rls_enforce', 'app.tenant_id')) g WHERE cfg ~* '^app\\.(rls_enforce|tenant_id)='", []),
        sql.query("SELECT n.nspname AS schemaname, c.relname AS tablename FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND (c.relforcerowsecurity OR (c.relrowsecurity AND NOT pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE'))) AND n.nspname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2", []),
        sql.query("SELECT p.schemaname, p.tablename, p.policyname, p.permissive, p.cmd, p.qual, ('public' = ANY(p.roles::pg_catalog.text[]) OR EXISTS (SELECT 1 FROM pg_catalog.unnest(p.roles::pg_catalog.text[]) AS r WHERE r <> 'public' AND pg_catalog.pg_has_role(current_user, r, 'USAGE'))) AS applies_to_role FROM pg_catalog.pg_policies p JOIN pg_catalog.pg_namespace n ON n.nspname = p.schemaname JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = p.tablename WHERE c.relkind IN ('r', 'p') AND (c.relforcerowsecurity OR (c.relrowsecurity AND NOT pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE'))) AND n.nspname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2, 3", []),
      ], { readOnly: true });
      return {
        bypassesRls: Boolean(role && role.bypasses_rls),
        roleName: role ? String(role.role_name || '') : '',
        rlsEnforce: role ? String(role.rls_enforce || '') : '',
        tenantId: role ? String(role.tenant_id || '') : '',
        persistedGucs: Array.isArray(gucRow && gucRow.persisted_gucs) ? gucRow.persisted_gucs : [],
        forcedTables: forcedTables.map((t) => `${t.schemaname}.${t.tablename}`),
        policies,
      };
    },
  };
}

/** Write the Neon restore-point record (mode 600): host, never credentials. */
function writePitr(file, point, facts) {
  const body = {
    kind: 'neon-point-in-time', host: facts.host, database: facts.database,
    verified: false, timestamp: point.ts, lsn: point.lsn, pgDumpMajor: facts.dumpMajor, serverMajor: facts.serverMajor,
    reason: `pg_dump ${facts.dumpMajor} is older than server ${facts.serverMajor}: a logical dump is not possible, so this records the restore point; UNVERIFIED: nothing reads this record back or restores from it; restore by branching the Neon project from this timestamp/LSN by hand`,
  };
  fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

/** Keep the newest `keep` dumps (names sort by their UTC stamp); returns the removed names. */
function prune(dir, keep) {
  const names = fs.readdirSync(dir).filter((f) => DUMP_FILE.test(f)).sort();
  const old = names.slice(0, Math.max(0, names.length - keep));
  for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  return old;
}

async function takeSnapshot({ url, dir, from, to, keep = DEFAULT_KEEP, env = process.env, now = new Date(), db }) {
  const penv = url ? pgEnvFromUrl(url, env) : null;
  if (!penv) return { ok: false, code: 'no_url', reason: 'DATABASE_URL is missing or not a postgres:// URL' };
  const pooled = POOLER_HOST.test(penv.PGHOST || '');
  if (pooled) penv.PGHOST = directHost(penv.PGHOST);
  const target = describeTarget(url).replace(/-pooler(?=\.)/, '');
  const timeoutS = dumpTimeoutS(env);
  const verMain = run('pg_dump', ['--version'], penv, 30000);
  if (verMain.error && verMain.error.code === 'ENOENT') return { ok: false, code: 'pg_dump_missing', reason: 'pg_dump is not installed on this box' };
  const dumpMajor = majorOfToolVersion(verMain.stdout || '');
  if (!Number.isFinite(dumpMajor)) return { ok: false, code: 'version_unknown', reason: 'could not read the pg_dump version' };
  let serverMajor;
  let handle;
  try {
    handle = db || defaultDb(urlFromPgEnv(penv), penv);
    serverMajor = majorOfVersionNum(await handle.serverVersionNum());
  } catch (err) {
    return { ok: false, code: 'version_unknown', reason: `could not read the server version (SHOW server_version_num): ${String(err && err.message).slice(0, 120)}` };
  }
  if (!Number.isFinite(serverMajor) || serverMajor <= 0) return { ok: false, code: 'version_unknown', reason: 'the server version came back unreadable' };
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  } catch (err) {
    return { ok: false, code: 'dump_failed', reason: `snapshot directory ${dir} not usable: ${err.message}` };
  }
  const base = path.join(dir, `${stamp(now)}_${from}_to_${to}`);
  const host = penv.PGHOST;
  const info = { target, pooled, host, dumpMajor, serverMajor };
  if (dumpMajor < serverMajor) {
    if (!NEON_HOST.test(host)) {
      return { ok: false, code: 'version_mismatch', reason: `pg_dump is major ${dumpMajor} but the server is major ${serverMajor}: a dump from an older pg_dump is refused. Install postgresql-client-${serverMajor} (or newer) from the PGDG apt repository (apt.postgresql.org)` };
    }
    try {
      const point = await handle.restorePoint();
      const file = `${base}.neon-pitr.json`;
      writePitr(file, point, { host, database: penv.PGDATABASE, dumpMajor, serverMajor });
      return { ok: true, kind: 'neon-pitr', verified: false, path: file, ts: point.ts, lsn: point.lsn, pruned: prune(dir, keep), ...info };
    } catch (err) {
      return { ok: false, code: 'dump_failed', reason: `could not record a Neon restore point: ${String(err && err.message).slice(0, 160)}` };
    }
  }
  let enableRowSecurity = false;
  if (typeof handle.rlsDumpPosture === 'function') {
    let posture;
    try {
      posture = await handle.rlsDumpPosture();
    } catch (err) {
      return { ok: false, code: 'dump_failed', reason: `could not inspect RLS posture before pg_dump: ${String(err && err.message).slice(0, 160)}` };
    }
    let urlOptions = [];
    try { urlOptions = new URL(url).searchParams.getAll('options'); } catch { /* error-ok: url validated by pgEnvFromUrl */ }
    const pgOptions = [posture && posture.pgOptions, ...urlOptions, env && env.PGOPTIONS, process.env.PGOPTIONS, penv.PGOPTIONS].filter(Boolean).join(' ');
    const decision = evaluateRlsDumpPosture({ ...posture, pgOptions, expectedRole: penv.PGUSER || '' });
    if (!decision.ok) return { ok: false, code: decision.code, reason: decision.reason };
    enableRowSecurity = decision.enableRowSecurity;
  }
  return dumpAndVerify(`${base}.dump`, penv, timeoutS, dir, keep, { ...info, enableRowSecurity });
}

function dumpAndVerify(file, penv, timeoutS, dir, keep, info) {
  const dumpArgs = info.enableRowSecurity ? ['--enable-row-security', '-Fc', '-f', file] : ['-Fc', '-f', file];
  const prevUmask = process.umask(0o077);
  let d;
  try {
    d = run('pg_dump', dumpArgs, penv, timeoutS * 1000);
  } finally {
    process.umask(prevUmask);
  }
  if (d.error && d.error.code === 'ENOENT') return { ok: false, code: 'pg_dump_missing', reason: 'pg_dump is not installed on this box' };
  if (timedOut(d)) {
    fs.rmSync(file, { force: true });
    return { ok: false, code: 'dump_failed', reason: `pg_dump of ${info.target} timed out after ${timeoutS}s (GATETEST_MIGRATE_DUMP_TIMEOUT_S raises the bound)` };
  }
  if (d.error || d.status !== 0) {
    fs.rmSync(file, { force: true });
    return { ok: false, code: 'dump_failed', reason: `pg_dump of ${info.target} failed: ${(d.stderr || d.error?.message || `exit ${d.status}`).trim().slice(0, 300)}` };
  }
  try { fs.chmodSync(file, 0o600); } catch { /* error-ok: the 0077 umask already made it 0600; a chmod failure is reported by the verify below if the file is gone */ }
  const v = run('pg_restore', ['--list', file], penv, timeoutS * 1000);
  const entries = v.status === 0 ? String(v.stdout || '').split('\n').filter((l) => l.trim() && !l.startsWith(';')) : [];
  if (v.error || v.status !== 0 || entries.length === 0) {
    fs.rmSync(file, { force: true });
    return { ok: false, code: 'verify_failed', reason: `pg_restore --list of the snapshot ${timedOut(v) ? 'timed out' : v.status === 0 ? 'listed nothing' : 'failed'}; the dump was discarded` };
  }
  return { ok: true, kind: 'dump', path: file, entries: entries.length, pruned: prune(dir, keep), ...info };
}

module.exports = { takeSnapshot, evaluateRlsDumpPosture, isUnscopedReadQual, pgEnvFromUrl, urlFromPgEnv, describeTarget, prune, DEFAULT_KEEP, DEFAULT_DUMP_TIMEOUT_S };
