'use strict';
/**
 * Test-only upstreams for the Playwright journeys (docs/onboarding-audit/
 * 05-synthesis.md §7: "runs against fixtures, not live hosts").
 *
 * Preloaded into the dev server with NODE_OPTIONS=--require (see
 * e2e/fixtures/e2e-env.ts, which playwright.config.ts passes to webServer).
 * It replaces globalThis.fetch for exactly three hosts and passes every other
 * request through untouched:
 *
 *   github.com/login/oauth/access_token, api.github.com/user(/emails)
 *     The GitHub OAuth exchange the real /api/auth/callback performs. The
 *     browser half (github.com/login/oauth/authorize) is answered by the spec
 *     with page.route, so the whole round trip runs through the real routes.
 *
 *   https://api.<host of DATABASE_URL>/sql   (the Neon HTTP protocol)
 *     A small database for the queries the journeys make: the claim INSERT,
 *     the claim lookup and the dashboard's two SELECTs; the schema ledger read
 *     every store makes first (app/lib/migrate/require-schema.js), answered
 *     with the newest migration in migrations/schema, as a migrated database
 *     would; and the admin_sessions rows every admin sign-in writes and every
 *     admin request looks up (app/lib/admin-session-store.ts, GT-3.4). State
 *     is a JSON file (GATETEST_E2E_FAKE_DB_FILE) so every server process sees
 *     the same rows. Any other SELECT answers no rows, any other write answers
 *     zero rows changed, so other pages render their empty state.
 *
 * It switches on only when all three hold: GATETEST_E2E_FAKE_UPSTREAMS=1,
 * the site's own URL (NEXT_PUBLIC_BASE_URL) is localhost, and DATABASE_URL
 * names a host under the reserved `.invalid` TLD, which no real database can
 * have (fixture-server.cjs, the one definition of that rule). So a local
 * `next start` of a test build can use it, and a real box never can,
 * whatever else is set. Nothing here ships: it lives under e2e/
 * and no app code imports it.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports -- a --require preload must be CommonJS
const fs = require('fs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- a --require preload must be CommonJS
const path = require('path');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- a --require preload must be CommonJS
const { isFixtureServer } = require('./fixture-server.cjs');

// The localhost + `.invalid` rule lives in fixture-server.cjs (one definition,
// shared with e2e-env.ts, which mints the throwaway admin password by it).
const ON = process.env.GATETEST_E2E_FAKE_UPSTREAMS === '1' && isFixtureServer(process.env);

const GITHUB_USER = { login: 'e2e-octo', email: 'octo@e2e.test' };
const DB_FILE = process.env.GATETEST_E2E_FAKE_DB_FILE || '';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function loadDb() {
  // No file yet is an empty database (the first query of a run); any other read error is the fake's own fault and is thrown.
  const text = fs.existsSync(DB_FILE) ? fs.readFileSync(DB_FILE, 'utf8') : '{}';
  return { scans: [], admin_sessions: [], ...JSON.parse(text) };
}

/** The newest migration in the schema home: what schema_migrations holds on a migrated database. */
function latestMigration() {
  const dir = path.join(__dirname, '..', '..', 'migrations', 'schema');
  const versions = fs.readdirSync(dir).map((f) => /^(\d+)_.*\.sql$/.exec(f)).filter(Boolean).map((m) => Number(m[1]));
  if (versions.length === 0) throw new Error(`e2e fake database: no migrations in ${dir}`);
  return Math.max(...versions);
}

/** Is this admin_sessions row live now: not revoked and not expired (the store's WHERE). */
const sessionLive = (row) => row.revoked_at === null && Date.parse(row.expires_at) > Date.now();
function saveDb(db) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db));
}

/** Split a SQL list on top-level commas (no commas nest inside our VALUES). */
const splitList = (s) => s.split(',').map((x) => x.trim());

/** One value from a VALUES list: `$n` (optionally `::cast`) or a quoted literal. */
function valueOf(token, params) {
  const p = /^\$(\d+)(::\w+)?$/.exec(token);
  if (p) return params[Number(p[1]) - 1];
  const lit = /^'(.*)'$/.exec(token);
  if (lit) return lit[1];
  if (token === 'NULL') return null;
  throw new Error(`e2e fake database: cannot read VALUES token ${token}`);
}

const asText = (v) => (v === null || v === undefined ? null : typeof v === 'object' ? JSON.stringify(v) : String(v));

function rowsResult(columns, rows, dataTypeID = 25) {
  return {
    command: 'SELECT',
    rowCount: rows.length,
    fields: columns.map((name) => ({ name, dataTypeID })),
    rows: rows.map((r) => columns.map((c) => asText(r[c]))),
  };
}

const INT4 = 23;

/** The schema ledger and admin_sessions statements; null when `q` is none of them. */
function schemaOrSessionQuery(q, params) {
  if (/^SELECT COALESCE\(MAX\(version\), 0\)::int AS version FROM schema_migrations$/i.test(q)) {
    return rowsResult(['version'], [{ version: latestMigration() }], INT4);
  }
  let m = /^INSERT INTO admin_sessions \(([^)]+)\) VALUES \((.+)\)$/i.exec(q);
  if (m) {
    const cols = splitList(m[1]);
    const vals = splitList(m[2]).map((t) => valueOf(t, params));
    const row = { ...Object.fromEntries(cols.map((c, i) => [c, vals[i]])), created_at: new Date().toISOString(), revoked_at: null };
    const db = loadDb();
    db.admin_sessions.push(row);
    saveDb(db);
    return { command: 'INSERT', rowCount: 1, fields: [], rows: [] };
  }
  if (/^SELECT 1 AS ok FROM admin_sessions WHERE jti = \$1 AND subject = \$2 AND revoked_at IS NULL AND expires_at > NOW\(\) LIMIT 1$/i.test(q)) {
    const hit = loadDb().admin_sessions.filter((r) => r.jti === params[0] && r.subject === params[1] && sessionLive(r)).slice(0, 1);
    return rowsResult(['ok'], hit.map(() => ({ ok: 1 })), INT4);
  }
  m = /^UPDATE admin_sessions SET revoked_at = NOW\(\) WHERE (jti = \$1 AND )?revoked_at IS NULL( RETURNING jti)?$/i.exec(q);
  if (m) {
    const db = loadDb();
    const now = new Date().toISOString();
    const hit = db.admin_sessions.filter((r) => r.revoked_at === null && (!m[1] || r.jti === params[0]));
    for (const r of hit) r.revoked_at = now;
    saveDb(db);
    if (m[2]) return { ...rowsResult(['jti'], hit), command: 'UPDATE' };
    return { command: 'UPDATE', rowCount: hit.length, fields: [], rows: [] };
  }
  return null;
}

function runQuery(query, params) {
  const q = query.replace(/\s+/g, ' ').trim();
  const known = schemaOrSessionQuery(q, params);
  if (known) return known;
  let m = /^INSERT INTO scans \(([^)]+)\) VALUES \((.+)\) ON CONFLICT \(id\) DO NOTHING$/i.exec(q);
  if (m) {
    const cols = splitList(m[1]);
    const vals = splitList(m[2]).map((t) => valueOf(t, params));
    const row = Object.fromEntries(cols.map((c, i) => [c, vals[i]]));
    row.created_at = row.created_at || new Date().toISOString();
    const db = loadDb();
    const fresh = !db.scans.some((r) => r.id === row.id);
    if (fresh) { db.scans.unshift(row); saveDb(db); }
    return { command: 'INSERT', rowCount: fresh ? 1 : 0, fields: [], rows: [] };
  }
  m = /^SELECT id FROM scans WHERE id = \$1 LIMIT 1$/i.exec(q);
  if (m) return rowsResult(['id'], loadDb().scans.filter((r) => r.id === params[0]).slice(0, 1));
  m = /^SELECT (.+) FROM scans WHERE LOWER\(customer_email\) = \$1 ORDER BY created_at DESC LIMIT 50$/i.exec(q);
  if (m) {
    const cols = splitList(m[1]);
    const rows = loadDb().scans.filter((r) => String(r.customer_email || '').toLowerCase() === params[0]);
    return rowsResult(cols, rows);
  }
  if (/^SELECT /i.test(q)) return rowsResult([], []);
  return { command: 'UPDATE', rowCount: 0, fields: [], rows: [] };
}

function fakeDatabase(init) {
  let body;
  try { body = JSON.parse(String(init && init.body)); } catch { return json({ message: 'e2e fake database: unreadable body' }, 400); }
  if (Array.isArray(body.queries)) return json({ results: body.queries.map((x) => runQuery(x.query, x.params || [])) });
  try { return json(runQuery(body.query, body.params || [])); } catch (err) { return json({ message: String(err.message) }, 400); }
}

if (ON) {
  if (!DB_FILE) throw new Error('upstream-fakes: GATETEST_E2E_FAKE_DB_FILE is required');
  let dbHost = '';
  try { dbHost = new URL(process.env.DATABASE_URL || '').hostname.replace(/^[^.]+\./, 'api.'); } catch { dbHost = ''; }
  const realFetch = globalThis.fetch;
  globalThis.fetch = async function e2eFetch(input, init) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://github.com/login/oauth/access_token')) {
      return json({ access_token: 'e2e-access-token', token_type: 'bearer', scope: 'read:user,user:email' });
    }
    if (url === 'https://api.github.com/user/emails') {
      return json([{ email: GITHUB_USER.email, primary: true, verified: true, visibility: 'public' }]);
    }
    if (url === 'https://api.github.com/user') return json(GITHUB_USER);
    if (dbHost && url === `https://${dbHost}/sql`) return fakeDatabase(init);
    return realFetch(input, init);
  };
}

module.exports = { GITHUB_USER };
