// =============================================================================
// THE ADMIN SESSION STORE ON A REAL POSTGRES (GT-3.4 part 2)
// =============================================================================
// tests/admin-session-revocation.test.js runs the store against an in-memory
// stand-in that only understands the statements' text. It cannot show the SQL
// is VALID, that `expires_at > NOW()` accepts the untyped ISO string the Neon
// driver sends, or that the primary key really rejects a repeated jti. This
// file transpiles website/app/lib/admin-session-store.ts and points its
// `getDb` at a throwaway PostgreSQL (tests/helpers/pg-local.js: untyped
// parameters like the Neon driver), then runs the store's own functions:
//   - on an empty database the store is NOT CHECKED and creates nothing; after the migration
//     runner (ADR-003) a second instance is just as happy
//   - create, then an active lookup
//   - revoke one: the other session is still active
//   - revoke-all: every live session ends, the count is right
//   - an expired row is not active; a wrong subject is not active
//   - the jti primary key rejects a duplicate
// When no PostgreSQL 16+ is installed the suite says NOT CHECKED, never a pass;
// GATETEST_REQUIRE_PG=1 (set by the merge gate) turns that into a failure.
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..', '..');
const WEB = path.join(ROOT, 'website');
const STORE = path.join(WEB, 'app', 'lib', 'admin-session-store.ts');
const { startLocalPg } = require('../helpers/pg-local');
const { runMigrations } = require(path.join(WEB, 'app', 'lib', 'migrate', 'runner'));
const { fromUrl } = require(path.join(WEB, 'app', 'lib', 'migrate', 'adapter'));
const gate = require(path.join(WEB, 'app', 'lib', 'migrate', 'require-schema'));
const MIGRATIONS = path.join(WEB, 'migrations', 'schema');

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# admin-session-store-pg: ${skip}\n`);

// Unavailable: ONE skipped test (or a failure when the gate requires PG), the
// same shape as tests/heavy/scan-queue-real-postgres.test.js.
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

/** A fresh instance of the real store (its own schema-ready cache) over the throwaway server. */
function loadStore() {
  const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
  const { outputText } = ts.transpileModule(fs.readFileSync(STORE, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: STORE,
  });
  const m = new Module(STORE, module);
  m.filename = STORE;
  m.paths = Module._nodeModulePaths(path.dirname(STORE));
  const realRequire = m.require.bind(m);
  m.require = (id) => (id === './db' ? { getDb: () => pg.sql } : realRequire(id));
  m._compile(outputText, STORE);
  return m.exports;
}

suite('admin session store on a real PostgreSQL', () => {
  const { sql } = pg;
  let store;
  let savedUrl;
  const later = (ms) => new Date(Date.now() + ms);

  before(async () => {
    savedUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgres://throwaway'; // the store only checks it is set; getDb is pointed at pg.sql
    gate.useAdapterForTests(fromUrl(pg.url));
    store = loadStore();
    // Control (ADR-003): on a database with no schema the store is NOT CHECKED, denies, and creates nothing.
    const warn = console.warn; console.warn = () => {};
    try {
      assert.equal(await store.createAdminSession('early', 'password', later(60_000)), null, 'no schema: no session is stored');
      assert.equal(await store.adminSessionState('any', 'early'), 'not_checked', 'no schema: a session is never valid');
    } finally { console.warn = warn; }
    assert.equal((await sql`SELECT to_regclass('public.admin_sessions') IS NOT NULL AS present`)[0].present, false, 'the store created nothing');
    // The migration runner owns the table and its index.
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
  });
  after(() => {
    gate.useAdapterForTests(null);
    if (savedUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedUrl;
    pg.stop();
  });

  it('the schema is current, and a second instance is just as happy (the runner built the table)', async () => {
    const jti = await store.createAdminSession('ddl-one', 'password', later(60_000));
    assert.ok(jti, 'the first instance stored a row in the runner-built table');
    const second = loadStore();
    const jti2 = await second.createAdminSession('ddl-two', 'github', later(60_000));
    assert.ok(jti2, 'a second instance stored a row too');
    const cols = await sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'admin_sessions' ORDER BY column_name`;
    assert.deepEqual(cols.map((c) => c.column_name), ['created_at', 'expires_at', 'jti', 'kind', 'revoked_at', 'subject']);
  });

  it('create stores a row; the active lookup says active', async () => {
    const jti = await store.createAdminSession('alice', 'github', later(60_000));
    assert.match(jti, /^[A-Za-z0-9_-]{20,}$/);
    const [row] = await sql`SELECT subject, kind, revoked_at IS NULL AS live FROM admin_sessions WHERE jti = ${jti}`;
    assert.equal(row.subject, 'alice');
    assert.equal(row.kind, 'github');
    assert.equal(row.live, true);
    assert.equal(await store.adminSessionState(jti, 'alice'), 'active');
  });

  it('a jti that was never stored is inactive (control: not "not_checked")', async () => {
    assert.equal(await store.adminSessionState('no-such-jti', 'alice'), 'inactive');
  });

  it('revoke one: it stops being active and the other session still is', async () => {
    const a = await store.createAdminSession('bob', 'password', later(60_000));
    const b = await store.createAdminSession('bob', 'password', later(60_000));
    assert.equal(await store.adminSessionState(a, 'bob'), 'active');
    assert.equal(await store.revokeAdminSession(a), true);
    assert.equal(await store.adminSessionState(a, 'bob'), 'inactive');
    assert.equal(await store.adminSessionState(b, 'bob'), 'active');
  });

  it('revoke-all ends every live session and counts only the live ones', async () => {
    await sql`UPDATE admin_sessions SET revoked_at = NOW() WHERE revoked_at IS NULL`;
    const live = [];
    for (let i = 0; i < 3; i += 1) live.push(await store.createAdminSession(`carol${i}`, 'github', later(60_000)));
    const gone = await store.createAdminSession('carol-gone', 'github', later(60_000));
    await store.revokeAdminSession(gone);
    assert.equal(await store.revokeAllAdminSessions(), 3, 'three live rows were revoked, the already-revoked one is not counted');
    for (let i = 0; i < 3; i += 1) assert.equal(await store.adminSessionState(live[i], `carol${i}`), 'inactive');
    assert.equal(await store.revokeAllAdminSessions(), 0, 'nothing left to revoke');
  });

  it('an expired row is not active', async () => {
    const jti = await store.createAdminSession('dave', 'password', later(-60_000));
    assert.ok(jti, 'the row was stored');
    assert.equal(await store.adminSessionState(jti, 'dave'), 'inactive');
  });

  it('a wrong subject is not active (control: the right subject is)', async () => {
    const jti = await store.createAdminSession('erin', 'github', later(60_000));
    assert.equal(await store.adminSessionState(jti, 'erin'), 'active');
    assert.equal(await store.adminSessionState(jti, 'mallory'), 'inactive');
  });

  it('the jti primary key rejects a duplicate', async () => {
    const jti = await store.createAdminSession('frank', 'github', later(60_000));
    await assert.rejects(
      sql`INSERT INTO admin_sessions (jti, subject, kind, expires_at) VALUES (${jti}, ${'frank'}, ${'github'}, ${later(60_000).toISOString()})`,
      (e) => e.code === '23505' || /duplicate key|unique/i.test(String(e && e.message)),
    );
    const rows = await sql`SELECT jti FROM admin_sessions WHERE jti = ${jti}`;
    assert.equal(rows.length, 1);
  });
});
