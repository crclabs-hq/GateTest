'use strict';

/**
 * Shared test seam for the Mission Control core (tests/control-*.test.js).
 *   loadControl(rel)  compile a website/**.ts module (and its relative imports)
 *                     with the website's own TypeScript; `next/server` and
 *                     lib/db are doubles, every other file is the real one.
 *   makeFakeSql()     an in-memory stand-in for the Neon client that dispatches
 *                     on the statements' text and rolls a transaction back whole.
 *   makeReq()         a request double: headers, the gt_console cookie, a body.
 * Nothing here is a cache the code under test can see: each load is fresh.
 */

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));

const nextServer = {
  NextRequest: class {},
  NextResponse: { json: (body, init = {}) => ({ status: init.status || 200, body, headers: init.headers || {} }) },
};

function resolveFile(from, id) {
  let base;
  if (id.startsWith('@/')) base = path.join(WEB, id.slice(2));
  else if (id.startsWith('@lib/')) base = path.join(ROOT, 'lib', id.slice(5));
  else base = path.resolve(path.dirname(from), id);
  const tries = [base, `${base}.ts`, `${base}.js`, path.join(base, 'index.ts')];
  return tries.find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
}

function loadControl(rel, overrides = {}) {
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    if (file.endsWith('app/lib/db.ts')) return { getDb: () => { throw new Error('getDb is not available in tests'); } };
    if (!file.endsWith('.ts')) return require(file);
    const m = new Module(file, module);
    m.filename = file;
    m.paths = Module._nodeModulePaths(path.dirname(file));
    cache.set(file, m);
    m.require = (id) => {
      if (id === 'next/server') return nextServer;
      if (id.startsWith('.') || id.startsWith('@/') || id.startsWith('@lib/')) {
        const target = resolveFile(file, id);
        if (!target) throw new Error(`cannot resolve ${id} from ${file}`);
        const rewritten = Object.keys(overrides).find((k) => target.endsWith(k));
        return rewritten ? overrides[rewritten] : load(target);
      }
      return require(id);
    };
    const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
      fileName: file,
    });
    m._compile(outputText, file);
    return m.exports;
  }
  return load(path.join(WEB, rel));
}

/** A21: a session found by its display handle (the SQL digest in lib/control/session-handle.ts, computed here in JS). */
const handleOf = (id) => require('node:crypto').createHash('sha256').update(`gatetest-session-handle:v1:${id}`).digest('hex').slice(0, 16);
const sessionOf = (db, text, key) => (/gatetest-session-handle/.test(text)
  ? [...db.sessions.values()].find((x) => handleOf(x.id) === key && !x.revoked_at)
  : db.sessions.get(key));

const flat = (strings) => strings.reduce((t, s, i) => t + (i ? `$${i}` : '') + s, '').replace(/\s+/g, ' ').trim();

function makeFakeSql(opts = {}) {
  const db = {
    sessions: new Map(), roles: [], audit: [], events: [], ledger: new Map(), statements: [], nextEvent: 1,
  };
  const flags = { failTransaction: false, failAuditInsert: false, down: false };
  const rows = (text, v) => {
    if (flags.down) throw new Error('connection refused');
    if (/^SELECT role FROM control_roles/.test(text)) return db.roles.filter((r) => r.login === v[0]);
    if (/^INSERT INTO control_roles/.test(text)) {
      if (!db.roles.some((r) => r.role === 'owner')) v[0].forEach((l) => db.roles.push({ login: l, role: 'owner' }));
      return [];
    }
    if (/^INSERT INTO control_sessions/.test(text)) {
      db.sessions.set(v[0], { id: v[0], login: v[1], role: v[2], ua_hash: v[3], ip24: v[4], created_at: v[5], last_seen_at: v[6], expires_at: v[7], revoked_at: null });
      return [];
    }
    if (/^SELECT .* FROM control_sessions WHERE id/.test(text)) return db.sessions.has(v[0]) ? [{ ...db.sessions.get(v[0]) }] : [];
    if (/^UPDATE control_sessions SET last_seen_at/.test(text)) { const s = db.sessions.get(v[1]); if (s) s.last_seen_at = v[0]; return []; }
    if (/^UPDATE control_sessions SET revoked_at/.test(text)) { const s = sessionOf(db, text, v[1]); if (s && !s.revoked_at) s.revoked_at = v[0]; return []; }
    return auditEventsMigrations(text, v);
  };
  const auditEventsMigrations = (text, v) => {
    if (/^SELECT seq, entry_hash FROM control_audit/.test(text)) return db.audit.length ? [{ ...db.audit[db.audit.length - 1] }] : [];
    if (/^INSERT INTO control_audit/.test(text)) {
      if (flags.failAuditInsert) throw new Error('audit insert refused');
      if (db.audit.some((r) => r.seq === v[0])) throw new Error('duplicate key value violates unique constraint (seq)');
      db.audit.push({ seq: v[0], at: v[1], actor: v[2], role: v[3], ip: v[4], ua: v[5], action: v[6], input_sha256: v[7],
        before_state: JSON.parse(v[8]), after_state: JSON.parse(v[9]), prev_hash: v[10], entry_hash: v[11] });
      return [];
    }
    if (/^SELECT \* FROM control_audit/.test(text)) return db.audit.filter((r) => r.seq > v[0] && r.seq <= v[1]).slice(0, v[2]).map((r) => ({ ...r }));
    if (/^INSERT INTO control_events/.test(text)) { db.events.push({ id: db.nextEvent++, at: new Date().toISOString(), kind: v[0], actor: v[1], host: v[2], data: JSON.parse(v[3]) }); return []; }
    if (/^SELECT id, at, kind, actor, host, data FROM control_events/.test(text)) return db.events.filter((e) => e.id > v[0]).slice(0, v[1]);
    if (/^SELECT version, name, checksum FROM schema_migrations/.test(text)) {
      return [...db.ledger.values()].sort((a, b) => a.version - b.version);
    }
    if (/^INSERT INTO schema_migrations/.test(text)) {
      db.ledger.set(`${v[1]}.sql`, { version: Number(v[0]), name: String(v[1]), checksum: String(v[2]) });
      return [];
    }
    if (/^SELECT name, sha256 FROM control_migrations/.test(text)) return [...db.ledger].map(([name, sha256]) => ({ name, sha256 }));
    if (/^INSERT INTO control_migrations/.test(text)) { db.ledger.set(v[0], v[1]); return []; }
    return [];
  };
  const run = (text, values) => rows(text, values);
  const lazy = (text, values) => ({ text, values, exec: () => run(text, values), then: (res, rej) => { try { return Promise.resolve(run(text, values)).then(res, rej); } catch (e) { return Promise.reject(e).then(res, rej); } } });
  const sql = (strings, ...values) => lazy(flat(strings), values);
  // expectRows wraps a statement in a data-modifying CTE plus a count check the fake cannot run as SQL: unwrap it,
  // run the inner statement, and raise the marker the database raises when the count is wrong. Row counts are
  // known for the session revoke only (a live session); any other wrapped statement is counted as one row.
  // tests/heavy/control-actions-rowcount-pg.test.js proves the real SQL.
  const WRAP = /^WITH control_expect AS \((.*) RETURNING 1\) SELECT CASE WHEN \(SELECT count\(\*\) FROM control_expect\) (>=|=) (\d+) THEN/;
  const wrapped = (t, params) => {
    const m = WRAP.exec(t);
    const inner = sql(Object.assign([m[1]], { raw: [m[1]] }), ...params);
    const exec = () => {
      const s = /^UPDATE control_sessions SET revoked_at/.test(m[1]) ? sessionOf(db, m[1], params[1]) : null;
      const touched = /^UPDATE control_sessions SET revoked_at/.test(m[1]) ? (s && !s.revoked_at ? 1 : 0) : 1;
      if (!(m[2] === '>=' ? touched >= Number(m[3]) : touched === Number(m[3]))) {
        throw new Error(`invalid input syntax for type integer: "control_expected_rows_not_met:${touched}"`);
      }
      return inner.exec();
    };
    return { text: t, values: params, exec, then: (res, rej) => { try { return Promise.resolve(exec()).then(res, rej); } catch (e) { return Promise.reject(e).then(res, rej); } } };
  };
  sql.query = (text, params = []) => {
    const t = text.replace(/\s+/g, ' ').trim();
    if (WRAP.test(t)) return wrapped(t, params);
    const exec = () => { db.statements.push(t); return []; };
    return { text: t, values: params, exec, then: (res, rej) => Promise.resolve(exec()).then(res, rej) };
  };
  sql.transaction = async (list) => {
    if (flags.failTransaction) throw new Error('transaction refused');
    const snap = { sessions: new Map([...db.sessions].map(([k, s]) => [k, { ...s }])), audit: db.audit.map((r) => ({ ...r })), events: db.events.slice(), ledger: new Map(db.ledger), statements: db.statements.slice(), nextEvent: db.nextEvent };
    try {
      const out = [];
      for (const q of list) out.push(q.exec()); // synchronous: a real transaction is atomic too
      return out;
    } catch (err) {
      Object.assign(db, snap);
      throw err;
    }
  };
  void opts;
  return { sql, db, flags };
}

function makeReq({ method = 'GET', headers = {}, cookie, body, url = 'https://example.test/api/control/x' } = {}) {
  const h = new Headers({ 'user-agent': 'UA-1', 'x-forwarded-for': '203.0.113.7', ...headers });
  if (cookie) h.set('cookie', `other=1; gt_console=${cookie}`);
  return {
    method,
    headers: h,
    cookies: { get: (n) => (n === 'gt_console' && cookie ? { value: cookie } : undefined) },
    nextUrl: new URL(url),
    json: async () => body,
  };
}

const SAME = { 'sec-fetch-site': 'same-origin' };
const KEY = 'test-audit-key-0123456789abcdef';

module.exports = { loadControl, makeFakeSql, makeReq, SAME, KEY, ROOT, WEB };
