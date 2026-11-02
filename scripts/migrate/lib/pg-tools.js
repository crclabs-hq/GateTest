'use strict';

/**
 * Process helpers for the Neon-to-own-Postgres migration: a connection URL is
 * turned into libpq environment variables (never argv, so `ps` shows no
 * secret) and every line the tools print passes through a redactor that knows
 * the host, user and password of both URLs.
 */

const { spawn, spawnSync } = require('node:child_process');

class Refusal extends Error {}

/** URL query parameter -> libpq environment variable. Anything else is refused, never dropped. */
const PARAM_ENV = {
  sslmode: 'PGSSLMODE', sslrootcert: 'PGSSLROOTCERT', sslcert: 'PGSSLCERT', sslkey: 'PGSSLKEY',
  channel_binding: 'PGCHANNELBINDING', connect_timeout: 'PGCONNECT_TIMEOUT', application_name: 'PGAPPNAME',
};

/** postgresql://user:pw@host:port/db?sslmode=require&host=/sock -> libpq env. */
function connEnv(url) {
  let u;
  try { u = new URL(url); } catch { throw new Error('connection URL is not a valid postgresql:// URL'); }
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error('connection URL must start with postgresql://');
  const q = u.searchParams;
  if (/-pooler(\.|$)/.test(u.hostname)) throw new Refusal('the URL names a pooled endpoint (-pooler in the host): the pooler rejects the session options this tool pins. Use the direct, non-pooled connection string.');
  for (const k of q.keys()) if (k !== 'host' && !PARAM_ENV[k]) throw new Refusal(`connection URL parameter "${k}" is not supported (supported: host, ${Object.keys(PARAM_ENV).join(', ')}); refusing rather than silently dropping it.`);
  const env = {
    PGHOST: q.get('host') || decodeURIComponent(u.hostname),
    PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, '')),
    // Fingerprints compare row text: pin every session setting that changes it.
    PGOPTIONS: '-c timezone=UTC -c datestyle=ISO,MDY -c extra_float_digits=3 -c intervalstyle=postgres',
  };
  if (u.port) env.PGPORT = u.port;
  if (u.username) env.PGUSER = decodeURIComponent(u.username);
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  for (const [k, v] of Object.entries(PARAM_ENV)) if (q.get(k)) env[v] = q.get(k);
  if (!env.PGDATABASE) throw new Error('connection URL names no database');
  return env;
}

/** Strings that must never reach a log: the URLs, and their pieces. */
function secretsOf(urls) {
  const out = new Set();
  for (const url of urls) {
    out.add(url);
    try {
      const e = connEnv(url);
      for (const k of ['PGHOST', 'PGPASSWORD', 'PGUSER']) if (e[k] && e[k].length > 2) out.add(e[k]);
    } catch { /* error-ok — a bad URL is reported by the caller; nothing to redact from it */ }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

function redactor(secrets) {
  return (text) => secrets.reduce((t, s) => t.split(s).join('[redacted]'), String(text));
}

function run(cmd, args, env, opts = {}) {
  const r = spawnSync(cmd, args, { env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts });
  return { status: r.status === null ? 1 : r.status, out: r.stdout || '', err: r.stderr || '', error: r.error };
}

/** Streams a command's stdout into `onData` (used to hash COPY output). */
function stream(cmd, args, env, onData) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stdout.on('data', onData);
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => resolve({ status: 1, err: String(e.message) }));
    child.on('close', (code) => resolve({ status: code === null ? 1 : code, err }));
  });
}

function majorOfVersionNum(n) { return Math.floor(Number(n) / 10000); }
function majorOfToolVersion(text) { const m = /(\d+)(?:\.\d+)*/.exec(String(text).replace(/^.*?\)\s*/, '')); return m ? Number(m[1]) : NaN; }

/** True when the path's mtime is more than a day before `now` (false if it cannot be read). */
function olderThanADay(p, now) {
  try { return now - require('node:fs').statSync(p).mtimeMs > 86400000; } catch { return false; }
}

module.exports = { olderThanADay, Refusal, connEnv, secretsOf, redactor, run, stream, majorOfVersionNum, majorOfToolVersion };
