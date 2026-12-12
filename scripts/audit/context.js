'use strict';

/**
 * The auditor's I/O, built once and handed to every probe as `ctx`, so a test
 * can pass fakes and a probe never reaches for the network, the shell or the
 * database itself. Everything here is read-only:
 *
 *   ctx.sql(text, params)      one SELECT/WITH/SHOW, refused otherwise (lib.readOnly),
 *                              on a session forced to default_transaction_read_only
 *   ctx.exec(cmd, args)        a bounded child process; never a shell
 *   ctx.getJson(path, opts)    GET on the local web unit (loopback)
 *   ctx.getForge(url, token)   GET on the forge, bearer token
 *
 * Nothing here keeps state between runs: the pool is a resource, no row lives in it.
 */

const { execFile } = require('child_process');
const { readOnly, DB_UNCONFIGURED } = require('./lib');
const { resolveDatabaseUrl } = require('./db-env');
const { DB_UNREADABLE, sanitize } = require('./db-fault');

const DEFAULT_BASE = 'http://127.0.0.1:3000';
const EXEC_TIMEOUT_MS = 15000;
const HTTP_TIMEOUT_MS = 8000;
// Every audit statement: well under the unit's 3 min start timeout, and under the web driver's 30 s default.
const STATEMENT_TIMEOUT_MS = 20000;

/** The read-only and statement-timeout session options, merged into any PGOPTIONS already set. */
function readOnlyPgOptions(existing) {
  let out = existing || '';
  if (!out.includes('default_transaction_read_only')) out = `${out ? `${out} ` : ''}-c default_transaction_read_only=on`;
  if (!out.includes('statement_timeout')) out = `${out} -c statement_timeout=${STATEMENT_TIMEOUT_MS}`;
  return out;
}

/** The web driver sets statement_timeout itself (30 s), which wins over PGOPTIONS; its own knob carries ours. */
const driverEnv = (env) => ({ ...env, GATETEST_DB_STATEMENT_TIMEOUT_MS: String(STATEMENT_TIMEOUT_MS) });

function makeSql(env) {
  let query = null;
  let url = '';
  return readOnly(async (text, params) => {
    if (!query) {
      url = resolveDatabaseUrl(env).url;
      if (!url) throw new Error(DB_UNCONFIGURED);
      // The pg driver reads PGOPTIONS at connect time: every session is read-only before its first statement.
      process.env.PGOPTIONS = readOnlyPgOptions(process.env.PGOPTIONS);
      const { createSql } = require('../../website/app/lib/db-driver');
      try {
        const sql = createSql(url, {}, driverEnv(process.env));
        query = (t, p) => sql.query(t, p);
      } catch {
        throw new Error(`${DB_UNREADABLE}: malformed-url`); // driver text can hold the URL: never copied
      }
    }
    try {
      return await query(text, params);
    } catch (err) {
      throw sanitize(err, url);
    }
  });
}

function exec(cmd, args, { env } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      if (!err) return resolve({ ok: true, code: 0, stdout, stderr });
      resolve({ ok: false, code: typeof err.code === 'number' ? err.code : null, stdout: stdout || '', stderr: stderr || '', error: err.message });
    });
  });
}

async function httpGet(fetchImpl, url, headers, { allowNonJson = false } = {}) {
  try {
    const res = await fetchImpl(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS), redirect: 'manual' });
    let body = null;
    try {
      body = await res.json();
    } catch (err) {
      if (!allowNonJson && res.ok) return { ok: false, status: res.status, body: null, error: `not JSON: ${err.message}`.slice(0, 80) };
    }
    return { ok: res.ok, status: res.status, body, error: null };
  } catch (err) {
    return { ok: false, status: null, body: null, error: err && err.message ? err.message : String(err) };
  }
}

/** @param {{env?: object, now?: Date, fetchImpl?: Function}} [opts] */
function buildContext({ env = process.env, now = new Date(), fetchImpl = globalThis.fetch } = {}) {
  const base = String(env.GATETEST_AUDIT_BASE || DEFAULT_BASE).replace(/\/+$/, '');
  return {
    env,
    now,
    sql: makeSql(env),
    exec,
    getJson: (path, opts) => httpGet(fetchImpl, `${base}${path}`, {}, opts),
    getForge: (url, token) => httpGet(fetchImpl, url, { authorization: `Bearer ${token}`, 'user-agent': 'GateTest-Estate-Audit/1.0' }),
  };
}

module.exports = { buildContext, readOnlyPgOptions, driverEnv, STATEMENT_TIMEOUT_MS, exec, DEFAULT_BASE };
