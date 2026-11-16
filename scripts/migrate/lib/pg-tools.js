'use strict';

/**
 * Process helpers for the Neon-to-own-Postgres migration: a connection URL is
 * turned into libpq environment variables (never argv, so `ps` shows no
 * secret) and every line the tools print passes through a redactor that knows
 * the host, user and password of both URLs.
 */

const { spawn, spawnSync } = require('node:child_process');

class Refusal extends Error {}

/** A Neon pooled endpoint: `-pooler` ends the first host label. The one definition (connEnv here, the deploy snapshot in website/app/lib/migrate/snapshot.js). */
const POOLER_HOST = /-pooler(\.|$)/;
/** The direct endpoint of a pooled Neon host (the same host minus `-pooler`); any other host unchanged. */
function directHost(hostname) { return String(hostname).replace(/-pooler(?=\.|$)/, ''); }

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
  if (POOLER_HOST.test(u.hostname)) throw new Refusal('the URL names a pooled endpoint (-pooler in the host): the pooler rejects the session options this tool pins. Use the direct, non-pooled connection string.');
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

const STALE_DUMP_NAME = /^gt-migrate-[A-Za-z0-9]{6}$/;

/**
 * What a sweep may remove: 'dir' (a real directory we own, named like an
 * mkdtemp result, older than a day) or 'link' (a symlink so named and old,
 * removed as a link, never followed). Anything else, including a plain file
 * or another user's directory, is null.
 */
function staleDumpKind(base, name, now, uid = process.getuid ? process.getuid() : -1) {
  if (!STALE_DUMP_NAME.test(name)) return null;
  const fs = require('node:fs');
  let st;
  try { st = fs.lstatSync(require('node:path').join(base, name)); } catch { return null; }
  if (now - st.mtimeMs <= 86400000) return null;
  if (st.isSymbolicLink()) return 'link';
  return st.isDirectory() && st.uid === uid ? 'dir' : null;
}

module.exports = { POOLER_HOST, directHost, staleDumpKind, Refusal, connEnv, secretsOf, redactor, run, stream, majorOfVersionNum, majorOfToolVersion };
