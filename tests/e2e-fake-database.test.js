'use strict';
/**
 * The Playwright server's database is the fake in
 * website/e2e/fixtures/upstream-fakes.cjs, which answers the Neon HTTP
 * protocol for the `.invalid` host e2e-env.ts sets. Two changes left it
 * unreachable, and the Website E2E nightly red, from 2026-10-31 on:
 *
 *   - #7552 (GT-3.4 part 2b) made every admin sign-in write an admin_sessions
 *     row and every admin request look it up; the fake answered the INSERT
 *     with zero rows and the lookup with none, so /api/admin/auth answered 503.
 *   - f5f8eded (GT-4.4) picks the `pg` driver for any host that is not Neon's,
 *     so `db.e2e.invalid` went to a TCP connect and DNS
 *     ("getaddrinfo ENOTFOUND db.e2e.invalid", nightly run 21, 2026-11-11),
 *     never to the fake: the sign-in-saves-the-scan journey lost its claim
 *     row, and since #8356 the admin lockout fails closed on it.
 *
 * These tests drive the real driver factory (db-driver.js) and the real
 * schema gate (migrate/require-schema.js) against the fake, in a child
 * process that preloads it exactly as the Playwright server does
 * (NODE_OPTIONS=--require, e2e-env.ts).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const WEBSITE = path.join(ROOT, 'website');
const FIXTURES = path.join(WEBSITE, 'e2e', 'fixtures');
const LIB = path.join(WEBSITE, 'app', 'lib');

const env = require(path.join(FIXTURES, 'e2e-env.ts'));
const { driverFor } = require(path.join(LIB, 'db-driver.js'));

const BASE = 'http://localhost:3999';
const PORT = 3999;

/** The highest migration number in the schema home: what the ledger of a migrated database says. */
function latestMigration() {
  const dir = path.join(WEBSITE, 'migrations', 'schema');
  const versions = fs.readdirSync(dir).map((f) => /^(\d+)_.*\.sql$/.exec(f)).filter(Boolean).map((m) => Number(m[1]));
  return Math.max(...versions);
}

/**
 * Run `script` in a child with the Playwright server's env (the fake preloaded
 * by NODE_OPTIONS, as the server gets it) and a fresh fake database file.
 * The child prints one JSON line; that is the result.
 */
function inServerEnv(script) {
  const dbFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gt-e2e-fake-db-')), 'db.json');
  const serverEnv = { ...env.e2eServerEnv(BASE, PORT, {}), GATETEST_E2E_FAKE_DB_FILE: dbFile };
  const run = spawnSync(process.execPath, ['--no-warnings', '-e', script], {
    cwd: WEBSITE,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...serverEnv, LIB },
    timeout: 30_000,
  });
  assert.equal(run.status, 0, `child failed: ${run.stderr}`);
  const line = run.stdout.trim().split('\n').pop();
  return JSON.parse(line);
}

describe('e2e fake database: the server env reaches it', () => {
  it('the server env makes db-driver choose the Neon HTTP driver, which is the protocol the fake answers', () => {
    const serverEnv = env.e2eServerEnv(BASE, PORT, {});
    assert.equal(driverFor(serverEnv.DATABASE_URL, serverEnv), 'neon');
  });

  it('control: the same URL with no override goes to pg, the TCP driver no fake answers', () => {
    const serverEnv = env.e2eServerEnv(BASE, PORT, {});
    assert.equal(driverFor(serverEnv.DATABASE_URL, {}), 'pg');
  });
});

describe('e2e fake database: what the stores ask before they read or write', () => {
  it('requireSchema(1) through the default adapter is ok, and the ledger reads the newest migration', () => {
    const out = inServerEnv(`
      const path = require('path');
      const { requireSchema } = require(path.join(process.env.LIB, 'migrate', 'require-schema.js'));
      const { createSql } = require(path.join(process.env.LIB, 'db-driver.js'));
      (async () => {
        const schema = await requireSchema(1);
        const rows = await createSql(process.env.DATABASE_URL).query('SELECT COALESCE(MAX(version), 0)::int AS version FROM schema_migrations', []);
        console.log(JSON.stringify({ schema, version: rows[0].version }));
      })().catch((e) => { console.error(e); process.exit(1); });
    `);
    assert.deepEqual(out.schema, { ok: true });
    assert.equal(out.version, latestMigration());
  });
});

describe('e2e fake database: admin sessions (admin-session-store.ts)', () => {
  const STORE = fs.readFileSync(path.join(LIB, 'admin-session-store.ts'), 'utf8');

  it('the statements below are the ones the store sends (whitespace aside)', () => {
    const flat = STORE.replace(/\s+/g, ' ');
    assert.ok(flat.includes('INSERT INTO admin_sessions (jti, subject, kind, expires_at) VALUES (${jti}, ${subject}, ${kind}, ${expiresAt.toISOString()})'));
    assert.ok(flat.includes('SELECT 1 AS ok FROM admin_sessions WHERE jti = ${jti} AND subject = ${subject} AND revoked_at IS NULL AND expires_at > NOW() LIMIT 1'));
    assert.ok(flat.includes('UPDATE admin_sessions SET revoked_at = NOW() WHERE jti = ${jti} AND revoked_at IS NULL'));
    assert.ok(flat.includes('UPDATE admin_sessions SET revoked_at = NOW() WHERE revoked_at IS NULL RETURNING jti'));
  });

  it('a recorded session is active, a revoked or expired one or a stranger is not, revoke-all returns the live ones', () => {
    const out = inServerEnv(`
      const path = require('path');
      const { createSql } = require(path.join(process.env.LIB, 'db-driver.js'));
      const sql = createSql(process.env.DATABASE_URL);
      const live = (jti, subject) => sql\`SELECT 1 AS ok FROM admin_sessions
        WHERE jti = \${jti} AND subject = \${subject} AND revoked_at IS NULL AND expires_at > NOW()
        LIMIT 1\`;
      const insert = (jti, expires) => sql\`INSERT INTO admin_sessions (jti, subject, kind, expires_at)
        VALUES (\${jti}, \${'admin'}, \${'password'}, \${expires})\`;
      (async () => {
        const future = new Date(Date.now() + 3600e3).toISOString();
        const past = new Date(Date.now() - 1000).toISOString();
        await insert('a', future);
        await insert('b', future);
        await insert('c', future);
        await insert('old', past);
        const r = {};
        r.active = (await live('a', 'admin')).length;
        r.otherSubject = (await live('a', 'someone-else')).length;
        r.unknown = (await live('zzz', 'admin')).length;
        r.expired = (await live('old', 'admin')).length;
        await sql\`UPDATE admin_sessions SET revoked_at = NOW() WHERE jti = \${'a'} AND revoked_at IS NULL\`;
        r.revoked = (await live('a', 'admin')).length;
        r.untouched = (await live('b', 'admin')).length;
        const all = await sql\`UPDATE admin_sessions SET revoked_at = NOW() WHERE revoked_at IS NULL RETURNING jti\`;
        r.revokedAll = all.map((x) => x.jti).sort();
        r.afterAll = (await live('b', 'admin')).length + (await live('c', 'admin')).length;
        console.log(JSON.stringify(r));
      })().catch((e) => { console.error(e); process.exit(1); });
    `);
    assert.deepEqual(out, {
      active: 1,
      otherSubject: 0,
      unknown: 0,
      expired: 0,
      revoked: 0,
      untouched: 1,
      revokedAll: ['b', 'c', 'old'],
      afterAll: 0,
    });
  });
});
