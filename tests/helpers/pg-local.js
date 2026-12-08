'use strict';

/**
 * A throwaway local PostgreSQL for tests that must prove what only a real
 * server can (atomic conditional writes under concurrency, statement
 * validity, parameter type inference).
 *
 * `startLocalPg()` finds the server binaries (PATH, then
 * /usr/lib/postgresql/<n>/bin), runs initdb into a temp directory, starts
 * the server on a private unix socket (no TCP), and returns a `sql`
 * tagged-template function with the Neon driver's calling convention:
 * values are sent as untyped parameters (`\bind` in psql ≥ 16 uses the
 * extended protocol exactly as the Neon HTTP driver does), so a statement
 * that needs a cast fails here the way it would in production.
 *
 * Rows come back from psql's CSV output: numbers as numbers, t/f as
 * booleans, an empty unquoted field as null. Good for the store's own
 * results; not a general driver.
 *
 * When the binaries are missing it returns `{ available: false, reason }`
 * and the caller says the check was NOT run — never a silent pass.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

/**
 * GATETEST_PG_LOCAL_BIN_DIRS (path-delimited; empty = none) REPLACES the
 * search above with exactly those directories. It exists so the "not checked"
 * path can be proven on a machine that has PostgreSQL: point it at an empty
 * directory and discovery fails for real, not by a stub.
 */
function findBin(name) {
  const only = process.env.GATETEST_PG_LOCAL_BIN_DIRS;
  if (only !== undefined) {
    for (const d of only.split(path.delimiter).filter(Boolean)) {
      const p = path.join(d, name);
      if (fs.existsSync(p)) return p;
    }
    return null;
  }
  const which = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
  if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
  const base = '/usr/lib/postgresql';
  if (!fs.existsSync(base)) return null;
  for (const v of fs.readdirSync(base).sort().reverse()) {
    const p = path.join(base, v, 'bin', name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** Root cannot run initdb/postgres; run them as the `postgres` account then. */
function asServerUser(cmd, args) {
  if (process.getuid && process.getuid() === 0) return ['runuser', ['-u', 'postgres', '--', cmd, ...args]];
  return [cmd, args];
}

function parseCsv(textOut) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let wasQuoted = false;
  const pushField = () => { row.push(wasQuoted ? field : (field === '' ? null : field)); field = ''; wasQuoted = false; };
  for (let i = 0; i < textOut.length; i += 1) {
    const ch = textOut[i];
    if (quoted) {
      if (ch === '"' && textOut[i + 1] === '"') { field += '"'; i += 1; } else if (ch === '"') quoted = false; else field += ch;
    } else if (ch === '"') { quoted = true; wasQuoted = true; } else if (ch === ',') pushField();
    else if (ch === '\n') { pushField(); rows.push(row); row = []; } else field += ch;
  }
  if (field !== '' || row.length) { pushField(); rows.push(row); }
  return rows;
}

function coerce(v) {
  if (v === null) return null;
  if (v === 't') return true;
  if (v === 'f') return false;
  // Only a value that survives the round trip is a number: a 64-zero hash is text, not 0.
  if (/^-?\d+(?:\.\d+)?$/.test(v) && String(Number(v)) === v) return Number(v);
  return v;
}

/**
 * `<query> \bind <params> <terminator>` for text parameters (null = SQL NULL,
 * inlined because psql's \bind has no NULL literal). `terminator` is the psql
 * command that runs the statement; `\g` prints its rows.
 */
function bindStatement(q0, params, terminator = '\\g') {
  let q = q0;
  if (params.some((p) => p === null)) {
    // psql's \bind has no NULL literal: inline NULL for those positions.
    let n = 0;
    const map = params.map((p) => (p === null ? null : (n += 1)));
    q = q.replace(/\$(\d+)/g, (_, k) => (map[k - 1] === null ? 'NULL' : `$${map[k - 1]}`));
  }
  const kept = params.filter((p) => p !== null);
  // psql meta-command quoting: inside '…', a quote is doubled and a
  // backslash escapes (\\ for a literal backslash).
  // A meta-command is one line, so newlines/tabs travel as escapes.
  const bindArgs = kept.map((p) => `'${p.replace(/\\/g, '\\\\').replace(/'/g, "''").replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}'`).join(' ');
  return { q, text: `${q.replace(/;\s*$/, '')} \\bind ${bindArgs} ${terminator}\n` };
}

/**
 * initdb arguments for the throwaway cluster. The encoding is pinned to
 * UTF8, the encoding production runs: without it initdb takes the encoding
 * from the runner's locale, and under LANG=C that is SQL_ASCII, where
 * length() counts bytes. That made the heavy neon-to-local test read 645000
 * for a 602000-character text column on CI (repair issue #22365).
 */
function initdbArgs(data) {
  return ['-D', data, '-A', 'trust', '-U', 'gt', '-E', 'UTF8', '--no-sync'];
}

function startLocalPg() {
  const initdb = findBin('initdb');
  const pgCtl = findBin('pg_ctl');
  const psql = findBin('psql');
  if (!initdb || !pgCtl || !psql) return { available: false, reason: 'PostgreSQL server binaries (initdb, pg_ctl, psql) not found' };
  const psqlVersion = Number((spawnSync(psql, ['--version'], { encoding: 'utf8' }).stdout.match(/(\d+)\./) || [])[1]);
  if (!(psqlVersion >= 16)) return { available: false, reason: `psql ${psqlVersion} has no \\bind (needs 16+)` };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-pg-'));
  const data = path.join(dir, 'data');
  const sock = path.join(dir, 'sock');
  fs.mkdirSync(sock);
  if (process.getuid && process.getuid() === 0) spawnSync('chown', ['-R', 'postgres', dir]);
  const run = (cmd, args) => { const [c, a] = asServerUser(cmd, args); return spawnSync(c, a, { encoding: 'utf8' }); };
  // A "not available" return owns nothing afterwards: its temp dir goes too.
  const unavailable = (reason) => { fs.rmSync(dir, { recursive: true, force: true }); return { available: false, reason }; };
  const init = run(initdb, initdbArgs(data));
  if (init.status !== 0) return unavailable(`initdb failed: ${(init.stderr || '').slice(0, 200)}`);
  const start = run(pgCtl, ['-D', data, '-o', `-c listen_addresses='' -c unix_socket_directories=${sock} -c fsync=off`, '-w', 'start', '-l', path.join(dir, 'log')]);
  if (start.status !== 0) {
    run(pgCtl, ['-D', data, '-m', 'immediate', 'stop']);
    return unavailable(`pg_ctl start failed: ${(start.stderr || start.stdout || '').slice(0, 200)}`);
  }

  const conn = ['-X', '-q', '-h', sock, '-U', 'gt', '-d', 'postgres', '--csv', '-v', 'ON_ERROR_STOP=1'];

  /**
   * One statement as a psql script line: `<query> \bind <params> \g`.
   * `rewrite(text)` is a test-only hook that may alter the statement text.
   */
  function script(strings, values, rewrite) {
    let q = strings[0];
    for (let i = 0; i < values.length; i += 1) q += `$${i + 1}${strings[i + 1]}`;
    if (rewrite) q = rewrite(q);
    const params = values.map((v) => {
      if (v === null || v === undefined) return null;
      if (v instanceof Date) return v.toISOString();
      if (Array.isArray(v)) return `{${v.map((x) => `"${String(x).replace(/"/g, '\\"')}"`).join(',')}}`;
      return String(v);
    });
    return bindStatement(q, params);
  }

  function rowsOf(out) {
    const rows = parseCsv(out);
    if (rows.length === 0) return [];
    const [head, ...body] = rows;
    return body.map((r) => Object.fromEntries(head.map((h, i) => [h, coerce(r[i])])));
  }

  /** Neon-style tagged template over psql \bind. */
  function sql(strings, ...values) {
    const { q, text } = script(strings, values);
    return new Promise((resolve, reject) => {
      const child = spawn(psql, conn, { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('close', (code) => {
        if (code !== 0) return reject(new Error(`psql: ${err.trim() || `exit ${code}`}\n  in: ${q.slice(0, 160)}`));
        return resolve(rowsOf(out));
      });
      child.stdin.end(text);
    });
  }

  /** Run a callback batch inside one real PostgreSQL BEGIN...COMMIT transaction over psql. */
  sql.transaction = async (queriesOrFn) => {
    const tx = (strings, ...values) => ({ __pgLocalTx: true, ...script(strings, values) });
    const queries = typeof queriesOrFn === 'function' ? queriesOrFn(tx) : queriesOrFn;
    if (!Array.isArray(queries)) throw new TypeError('sql.transaction requires an array or callback returning an array');
    const parts = ['BEGIN;\n'];
    queries.forEach((entry, idx) => {
      if (!entry || !entry.__pgLocalTx) throw new Error('pg-local sql.transaction takes queries built with tx`...`');
      parts.push(entry.text, `\\echo @@GT_TX_SEP_${idx}\n`);
    });
    parts.push('COMMIT;\n');
    const res = await runScript(parts.join(''));
    if (res.code !== 0) throw new Error(`psql tx: ${res.err.trim() || `exit ${res.code}`}`);
    const results = [];
    let cursor = 0;
    for (let idx = 0; idx < queries.length; idx += 1) {
      const marker = `@@GT_TX_SEP_${idx}`;
      const pos = res.out.indexOf(marker, cursor);
      if (pos < 0) throw new Error(`psql tx: missing output marker ${marker}`);
      const chunk = res.out.slice(cursor, pos).replace(/^\n+|\n+$/g, '');
      results.push(chunk ? rowsOf(`${chunk}\n`) : []);
      cursor = pos + marker.length + (res.out[pos + marker.length] === '\n' ? 1 : 0);
    }
    return results;
  };

  /**
   * One psql run over a whole script (several statements, \\echo markers, a
   * transaction), for callers that need psql's own output rather than a
   * coerced row set. `args` are extra psql flags appended after the shared
   * connection flags (so a later -v overrides an earlier one). Resolves
   * `{ code, out, err }` and never rejects on a non-zero exit.
   */
  function runScript(textIn, args = []) {
    return new Promise((resolve) => {
      const child = spawn(psql, [...conn, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('close', (code) => resolve({ code, out, err }));
      child.stdin.end(textIn);
    });
  }

  const sessions = new Set();
  /**
   * A psql session that stays connected, for tests that need several
   * simultaneous connections released together (connect all, then fire — the
   * barrier) or a transaction held open. `session.sql(opts)` returns a
   * tagged template bound to the session; opts.hold = seconds to keep a
   * transaction open after the statement (BEGIN; stmt; sleep; COMMIT);
   * opts.rewrite(text) alters the statement text (e.g. to add a pg_sleep
   * between the statement's snapshot and its row locks).
   */
  function openSession() {
    const child = spawn(psql, conn, { stdio: ['pipe', 'pipe', 'pipe'] });
    const self = { out: '', err: '', waiters: [], ended: false };
    const check = () => {
      for (const w of [...self.waiters]) {
        const i = self.out.indexOf(w.marker);
        if (i < 0) continue;
        const got = self.out.slice(0, i);
        self.out = self.out.slice(i + w.marker.length).replace(/^\n/, '');
        self.waiters.splice(self.waiters.indexOf(w), 1);
        w.resolve(got);
      }
    };
    const wait = (marker) => new Promise((resolve, reject) => { self.waiters.push({ marker, resolve, reject }); check(); });
    child.stdout.on('data', (d) => { self.out += d; check(); });
    child.stderr.on('data', (d) => { self.err += d; });
    const exited = new Promise((resolve) => child.on('close', (code) => {
      self.ended = true;
      self.waiters.splice(0).forEach((w) => w.reject(new Error(`psql session ended (exit ${code}): ${self.err.trim()}`)));
      resolve(code);
    }));
    const session = {
      ready: wait('@@READY').then(() => undefined),
      sql(opts = {}) {
        return (strings, ...values) => {
          const done = wait('@@DONE');
          const { text } = script(strings, values, opts.rewrite);
          const body = opts.hold ? `BEGIN;\n${text}SELECT pg_sleep(${Number(opts.hold)}) \\g /dev/null\nCOMMIT;\n` : text;
          child.stdin.write(`${body}\\echo @@DONE\n`);
          return done.then(rowsOf);
        };
      },
      kill() { try { child.kill('SIGKILL'); } catch { /* error-ok — already ended */ } },
      async close() { child.stdin.end(); await exited; sessions.delete(session); },
    };
    child.stdin.write('\\echo @@READY\n');
    sessions.add(session);
    return session;
  }

  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    for (const s of sessions) s.kill();
    run(pgCtl, ['-D', data, '-m', 'immediate', 'stop']);
    fs.rmSync(dir, { recursive: true, force: true });
    if (fs.existsSync(dir)) throw new Error(`pg-local: could not remove ${dir}`);
  }
  // A test that dies before its `after` hook must not leave a server running.
  process.on('exit', () => { try { stop(); } catch { /* error-ok — exit path, nothing left to report to */ } });
  // 'exit' does not fire on a signal: scripts/run-tests.js sends SIGTERM on a
  // timeout and a cancelled CI job does the same, which left a postgres and
  // its dir behind per hang (review of PR 7194). Stop, then re-raise so the
  // process still dies of the signal it was sent. SIGKILL cannot be caught.
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    const onSignal = () => {
      try { stop(); } catch { /* error-ok — dying anyway; the signal is re-raised below */ }
      process.removeListener(sig, onSignal);
      process.kill(process.pid, sig);
    };
    process.once(sig, onSignal);
  }

  /** A libpq URL (unix socket, no password) for tools that take a connection string. */
  const urlFor = (db) => `postgresql://gt@localhost/${db}?host=${encodeURIComponent(sock)}`;
  // A DATABASE_URL for a real driver (the `pg` Pool): TCP is off, so the socket directory is the host.
  const url = urlFor('postgres');

  // socketDir lets a test point libpq clients (psql, pg_dump, shell scripts) at
  // this server with PGHOST; there is no TCP listener.
  return { available: true, sql, url, openSession, runScript, urlFor, stop, socketDir: sock };
}

module.exports = { startLocalPg, parseCsv, bindStatement, initdbArgs };
