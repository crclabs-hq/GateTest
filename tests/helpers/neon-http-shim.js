'use strict';

/**
 * The Neon serverless HTTP SQL endpoint, served over a throwaway local
 * PostgreSQL (tests/helpers/pg-local.js).
 *
 * The site's database driver is `neon(url)` from @neondatabase/serverless: one
 * `POST <endpoint>/sql` per query (or per transaction), no Postgres wire
 * protocol. This server speaks that HTTP protocol so the REAL site, built and
 * started unmodified, can run against a REAL PostgreSQL in a test.
 *
 * Request:  POST /sql, JSON body `{query, params}` or, for a transaction,
 *           `{queries: [{query, params}, ...]}`. Headers sent by the driver:
 *           Neon-Raw-Text-Output and Neon-Array-Mode (always true here: rows
 *           are arrays of Postgres TEXT, which the client parses by type id),
 *           Neon-Batch-Isolation-Level / -Read-Only / -Deferrable.
 * Response: `{fields, rows, rowCount, command}` (transaction: `{results: [...]}`).
 *           A failed statement is HTTP 400 `{message, severity, code, ...}`,
 *           which the driver rethrows as a NeonDbError.
 *
 * Types are real, not guessed: psql's `\gdesc` describes each statement's
 * result columns (the server's own answer), and the type names map to OIDs
 * through a table read from this server's pg_type. The client then parses
 * values by OID exactly as it does against Neon (int4 -> number, int8 and
 * numeric stay strings, jsonb -> object, timestamptz -> Date). A type this
 * server does not know is answered as text (OID 25) and counted in
 * `unknownTypes`, never silently coerced.
 *
 * Not implemented: server-side prepared statements, LISTEN/NOTIFY, COPY, the
 * `Neon-Connection-String` / auth headers (ignored), and `command` is derived
 * from the statement's first keyword (a CTE-led statement reports `SELECT`).
 * A statement with several commands is refused by Postgres' extended
 * protocol, as it is by Neon.
 */

const http = require('node:http');
const crypto = require('node:crypto');
const { parseCsv, bindStatement } = require('./pg-local');

const DRIVER_DOMAIN = 'gt-neon-shim.test';
const NO_RESULT = 'The command has no result, or the result has no columns.';

/** `{name -> oid}` from the server's own catalog (format_type of every non-relation type). */
async function loadTypeOids(pg) {
  const rows = await pg.sql`SELECT oid::int AS oid, format_type(oid, NULL) AS name FROM pg_type WHERE typrelid = 0 OR typtype = 'b'`;
  const byName = new Map();
  for (const r of rows) if (!byName.has(r.name)) byName.set(r.name, Number(r.oid));
  return byName;
}

/** Bare statement text for psql: no trailing semicolon, parameters left as $n. */
const bare = (q) => q.replace(/;\s*$/, '');

function commandOf(query) {
  const m = /^\s*(?:--[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*([A-Za-z]+)/.exec(query);
  return m ? m[1].toUpperCase() : 'SELECT';
}

function toParams(raw) {
  return (raw || []).map((p) => (p === null || p === undefined ? null : String(p)));
}

const nullMarker = (nonce) => `@@${nonce}:NULL`;

/** One psql script for all queries: per query a describe, the rows, the row count. */
function buildScript(queries, nonce, headers) {
  const iso = headers['neon-batch-isolation-level'];
  const ro = headers['neon-batch-read-only'] === 'true';
  const dfr = headers['neon-batch-deferrable'] === 'true';
  // psql's CSV prints NULL and '' alike (an empty field), so NULL gets a sentinel.
  const lines = ['\\set VERBOSITY verbose', '\\set SHOW_CONTEXT never', `\\pset null '${nullMarker(nonce)}'`];
  const batch = queries.length > 1 || headers.__batch;
  if (batch) {
    const mode = [iso ? `ISOLATION LEVEL ${String(iso).replace(/[^A-Za-z ]/g, '')}` : '', ro ? 'READ ONLY' : '', dfr ? 'DEFERRABLE' : ''].filter(Boolean).join(' ');
    lines.push(`BEGIN ${mode};`);
  }
  queries.forEach((q, i) => {
    const params = toParams(q.params);
    const { q: inlined, text } = bindStatement(q.query, params);
    lines.push(`\\echo @@${nonce}:D:${i}`, `${bare(inlined)} \\gdesc`);
    lines.push(`\\echo @@${nonce}:R:${i}`, text.replace(/\n$/, ''));
    lines.push(`\\echo @@${nonce}:N:${i} :ROW_COUNT`);
  });
  if (batch) lines.push('COMMIT;');
  return `${lines.join('\n')}\n`;
}

function fieldsOf(descCsv, typeOids, stats) {
  if (descCsv.trim() === NO_RESULT || descCsv.trim() === '') return [];
  return parseCsv(descCsv).slice(1).filter((r) => r.length >= 2).map(([name, type]) => {
    const key = String(type).replace(/\(\d[\d,]*\)/g, '');
    let oid = typeOids.get(key);
    if (oid === undefined) { oid = 25; stats.unknownTypes.push(String(type)); }
    return { name, dataTypeID: oid, tableID: 0, columnID: 0, dataTypeSize: -1, dataTypeModifier: -1, format: 'text' };
  });
}

function resultOf(i, text, nonce, typeOids, stats, query) {
  const grab = (tag, next) => {
    const a = text.indexOf(`@@${nonce}:${tag}:${i}\n`);
    const start = a + `@@${nonce}:${tag}:${i}\n`.length;
    return text.slice(start, text.indexOf(next, start));
  };
  const desc = grab('D', `@@${nonce}:R:${i}\n`);
  const rowsCsv = grab('R', `@@${nonce}:N:${i} `);
  const nAt = text.indexOf(`@@${nonce}:N:${i} `) + `@@${nonce}:N:${i} `.length;
  const rowCount = Number(text.slice(nAt, text.indexOf('\n', nAt)));
  const fields = fieldsOf(desc, typeOids, stats);
  // parseCsv reads an unquoted empty field as null; with the sentinel that is the empty string.
  const rows = fields.length === 0 ? [] : parseCsv(rowsCsv).slice(1).map((r) => r.map((v) => (v === nullMarker(nonce) ? null : (v === null ? '' : v))));
  return { command: commandOf(query), rowCount, rows, fields, rowAsArray: true };
}

/** The error object the driver turns into a NeonDbError (HTTP 400). */
function errorOf(err) {
  const m = /^(\w+):\s+(\w{5}):\s+([^\n]*)/m.exec(err);
  const detail = /^DETAIL:\s+(.*)$/m.exec(err);
  return { message: m ? m[3] : err.trim() || 'psql failed', severity: m ? m[1] : 'ERROR', code: m ? m[2] : undefined, detail: detail ? detail[1] : undefined };
}

async function handle(pg, typeOids, stats, req, body) {
  const isBatch = Array.isArray(body.queries);
  const queries = isBatch ? body.queries : [body];
  const nonce = crypto.randomBytes(6).toString('hex');
  const headers = { ...req.headers, __batch: isBatch };
  const run = await pg.runScript(buildScript(queries, nonce, headers));
  if (run.code !== 0) return { status: 400, json: errorOf(run.err) };
  const results = queries.map((q, i) => resultOf(i, run.out, nonce, typeOids, stats, q.query));
  return { status: 200, json: isBatch ? { results } : results[0] };
}

/**
 * Start the shim on 127.0.0.1 (random port). `pg` is a started
 * startLocalPg(). Resolves `{ port, url, endpoint, stats, stop }`; `url` is a
 * DATABASE_URL the neon() client accepts (`driverOrigin` is the host it will then call), `stats.requests` counts POST /sql
 * hits (a test that expects traffic asserts it is non-zero).
 */
async function startNeonHttpShim(pg) {
  const typeOids = await loadTypeOids(pg);
  const stats = { requests: 0, errors: 0, unknownTypes: [] };
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let out;
      try {
        if (req.method !== 'POST' || req.url.split('?')[0] !== '/sql') out = { status: 404, json: { message: 'not found' } };
        else {
          stats.requests += 1;
          out = await handle(pg, typeOids, stats, req, JSON.parse(Buffer.concat(chunks).toString('utf8')));
          if (out.status !== 200) stats.errors += 1;
        }
      } catch (e) {
        out = { status: 500, json: { message: `neon-http-shim: ${e && e.message}` } };
      }
      res.writeHead(out.status, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify(out.json));
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address();
  return {
    port,
    // The driver's default endpoint swaps the first host label for "api."
    // (https://api.<rest>/sql), so this URL makes it ask for DRIVER_ORIGIN; a
    // consumer that cannot set neonConfig (the bundled site) rewrites that
    // origin to `origin` (tests/helpers/neon-fetch-preload.cjs). `.test` never resolves.
    url: `postgresql://gt:gt@ep-shim.${DRIVER_DOMAIN}/postgres`,
    driverOrigin: `api.${DRIVER_DOMAIN}`,
    origin: `127.0.0.1:${port}`,
    endpoint: `http://127.0.0.1:${port}/sql`,
    stats,
    stop: () => new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    }),
  };
}

module.exports = { startNeonHttpShim, DRIVER_DOMAIN };
