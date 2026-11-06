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
 * Three states, never a quiet success: { ok: true, path } or
 * { ok: false, code, reason } with code 'no_url' | 'pg_dump_missing' | 'dump_failed'
 * | 'verify_failed'. The caller (db-migrate.js --snapshot) turns the code into an
 * exit status; the deploy turns that into its own numbered exit.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DUMP_FILE = /^\d{8}T\d{6}Z_\d+_to_\d+\.dump$/;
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

function run(cmd, args, env) {
  const r = spawnSync(cmd, args, { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r;
}

/** Keep the newest `keep` dumps (names sort by their UTC stamp); returns the removed names. */
function prune(dir, keep) {
  const names = fs.readdirSync(dir).filter((f) => DUMP_FILE.test(f)).sort();
  const old = names.slice(0, Math.max(0, names.length - keep));
  for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  return old;
}

function takeSnapshot({ url, dir, from, to, keep = DEFAULT_KEEP, env = process.env, now = new Date() }) {
  const penv = url ? pgEnvFromUrl(url, env) : null;
  if (!penv) return { ok: false, code: 'no_url', reason: 'DATABASE_URL is missing or not a postgres:// URL' };
  const target = describeTarget(url);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  } catch (err) {
    return { ok: false, code: 'dump_failed', reason: `snapshot directory ${dir} not usable: ${err.message}` };
  }
  const file = path.join(dir, `${stamp(now)}_${from}_to_${to}.dump`);
  const prevUmask = process.umask(0o077);
  let d;
  try {
    d = run('pg_dump', ['-Fc', '-f', file], penv);
  } finally {
    process.umask(prevUmask);
  }
  if (d.error && d.error.code === 'ENOENT') return { ok: false, code: 'pg_dump_missing', reason: 'pg_dump is not installed on this box' };
  if (d.error || d.status !== 0) {
    fs.rmSync(file, { force: true });
    return { ok: false, code: 'dump_failed', reason: `pg_dump of ${target} failed: ${(d.stderr || d.error?.message || `exit ${d.status}`).trim().slice(0, 300)}` };
  }
  try { fs.chmodSync(file, 0o600); } catch { /* error-ok: the 0077 umask already made it 0600; a chmod failure is reported by the verify below if the file is gone */ }
  const v = run('pg_restore', ['--list', file], penv);
  const entries = v.status === 0 ? String(v.stdout || '').split('\n').filter((l) => l.trim() && !l.startsWith(';')) : [];
  if (v.error || v.status !== 0 || entries.length === 0) {
    fs.rmSync(file, { force: true });
    return { ok: false, code: 'verify_failed', reason: `pg_restore --list of the snapshot ${v.status === 0 ? 'listed nothing' : 'failed'}; the dump was discarded` };
  }
  return { ok: true, path: file, entries: entries.length, pruned: prune(dir, keep), target };
}

module.exports = { takeSnapshot, pgEnvFromUrl, describeTarget, prune, DEFAULT_KEEP };
