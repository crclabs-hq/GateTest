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

function findBin(name) {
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
  if (/^-?\d+(?:\.\d+)?$/.test(v)) return Number(v);
  return v;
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
  const init = run(initdb, ['-D', data, '-A', 'trust', '-U', 'gt', '--no-sync']);
  if (init.status !== 0) return unavailable(`initdb failed: ${(init.stderr || '').slice(0, 200)}`);
  const start = run(pgCtl, ['-D', data, '-o', `-c listen_addresses='' -c unix_socket_directories=${sock} -c fsync=off`, '-w', 'start', '-l', path.join(dir, 'log')]);
  if (start.status !== 0) {
    run(pgCtl, ['-D', data, '-m', 'immediate', 'stop']);
    return unavailable(`pg_ctl start failed: ${(start.stderr || start.stdout || '').slice(0, 200)}`);
  }

  const conn = ['-X', '-q', '-h', sock, '-U', 'gt', '-d', 'postgres', '--csv', '-v', 'ON_ERROR_STOP=1'];

  /** Neon-style tagged template over psql \bind. */
  function sql(strings, ...values) {
    let q = strings[0];
    for (let i = 0; i < values.length; i += 1) q += `$${i + 1}${strings[i + 1]}`;
    const params = values.map((v) => {
      if (v === null || v === undefined) return null;
      if (v instanceof Date) return v.toISOString();
      if (Array.isArray(v)) return `{${v.map((x) => `"${String(x).replace(/"/g, '\\"')}"`).join(',')}}`;
      return String(v);
    });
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
    const script = `${q.replace(/;\s*$/, '')} \\bind ${bindArgs} \\g\n`;
    return new Promise((resolve, reject) => {
      const child = spawn(psql, conn, { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('close', (code) => {
        if (code !== 0) return reject(new Error(`psql: ${err.trim() || `exit ${code}`}\n  in: ${q.slice(0, 160)}`));
        const rows = parseCsv(out);
        if (rows.length === 0) return resolve([]);
        const [head, ...body] = rows;
        return resolve(body.map((r) => Object.fromEntries(head.map((h, i) => [h, coerce(r[i])]))));
      });
      child.stdin.end(script);
    });
  }

  function stop() {
    run(pgCtl, ['-D', data, '-m', 'immediate', 'stop']);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  return { available: true, sql, stop };
}

module.exports = { startLocalPg };
