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
 * | 'verify_failed' | 'version_unknown' | 'version_mismatch'. The caller
 * (db-migrate.js --snapshot) turns the code into an exit status; the deploy turns
 * that into its own numbered exit.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { POOLER_HOST, directHost, majorOfVersionNum, majorOfToolVersion } = require('../../../../scripts/migrate/lib/pg-tools');

const DUMP_FILE = /^\d{8}T\d{6}Z_\d+_to_\d+\.(dump|neon-pitr\.json)$/;
const NEON_HOST = /\.neon\.tech$/;
const DEFAULT_DUMP_TIMEOUT_S = 900;
const DEFAULT_KEEP = 5;

/** libpq environment for a postgres:// URL (query params host/port/sslmode honoured). */
function pgEnvFromUrl(url, base = process.env) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) return null;
  const env = { ...base };
  for (const k of Object.keys(env)) if (k.startsWith('PG') || k === 'DATABASE_URL') delete env[k];
  const q = u.searchParams;
  const set = (k, v) => { if (v) env[k] = v; };
  set('PGHOST', q.get('host') || decodeURIComponent(u.hostname));
  set('PGPORT', q.get('port') || u.port);
  set('PGUSER', decodeURIComponent(u.username));
  set('PGPASSWORD', decodeURIComponent(u.password));
  set('PGDATABASE', decodeURIComponent(u.pathname.replace(/^\//, '')));
  set('PGSSLMODE', q.get('sslmode'));
  return env;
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

/** The server facts through the app adapter: { versionNum } and the restore point. Injected in tests. */
function defaultDb(url, env) {
  const { fromUrl } = require('./adapter');
  const adapter = fromUrl(url, env);
  return {
    async serverVersionNum() {
      const rows = await adapter.query('SHOW server_version_num', []);
      return Number(rows[0] && (rows[0].server_version_num ?? Object.values(rows[0])[0]));
    },
    async restorePoint() {
      const rows = await adapter.query('SELECT now()::text AS ts, pg_current_wal_lsn()::text AS lsn', []);
      return { ts: String(rows[0].ts), lsn: String(rows[0].lsn) };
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
    handle = db || defaultDb(url, env);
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
  return dumpAndVerify(`${base}.dump`, penv, timeoutS, dir, keep, info);
}

function dumpAndVerify(file, penv, timeoutS, dir, keep, info) {
  const prevUmask = process.umask(0o077);
  let d;
  try {
    d = run('pg_dump', ['-Fc', '-f', file], penv, timeoutS * 1000);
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

module.exports = { takeSnapshot, pgEnvFromUrl, describeTarget, prune, DEFAULT_KEEP, DEFAULT_DUMP_TIMEOUT_S };
