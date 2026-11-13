'use strict';
/**
 * Admin lockout fails CLOSED (ADR-003 stage 3b batch 3b; a pre-existing defect).
 *
 * Until now checkLockout / recordFailure answered "not locked" on ANY database error, so a
 * database fault removed brute-force protection on the admin login. The REAL admin-lockout.ts and
 * the REAL /api/admin/auth route run here against a fake Postgres and a fake migration ledger.
 *
 * Control pairs:
 *   - schema current: five wrong guesses lock the key out (429), a right password before that signs in
 *   - schema behind: the login is refused 503 {state:"not_checked"}, ZERO statements, the password
 *     is never compared
 *   - database error on the lockout read: 503 {state:"unavailable"}, the password is never compared
 *   - the lockout counter write failing after a wrong guess: refused 503, not a bare 401
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ledger = require('./helpers/schema-ledger');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const APP = path.join(WEB, 'app');
const LIB = path.join(APP, 'lib');
const read = (p) => fs.readFileSync(p, 'utf8');

function loadTs(file, mocks = {}) {
  const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
  const { outputText } = ts.transpileModule(read(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: file,
  });
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const realRequire = m.require.bind(m);
  m.require = (id) => (Object.prototype.hasOwnProperty.call(mocks, id) ? mocks[id] : realRequire(id));
  m._compile(outputText, file);
  return m.exports;
}

/** A fake Postgres that understands exactly the statements admin-lockout.ts issues. */
function fakeLockoutDb() {
  const state = { attempts: new Map(), audit: [], queries: [], fail: false, failOnInsertAttempt: false };
  const sql = async (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    state.queries.push(text);
    if (state.fail) throw new Error('db down');
    if (/^SELECT failed_count, locked_until FROM admin_auth_attempts/.test(text)) {
      const r = state.attempts.get(values[0]);
      return r ? [{ failed_count: r.failed_count, locked_until: r.locked_until }] : [];
    }
    if (/^INSERT INTO admin_auth_attempts/.test(text)) {
      if (state.failOnInsertAttempt) throw new Error('write failed');
      const ip = values[0];
      const max = values[values.length - 2];
      const lockoutUntil = values[values.length - 1];
      const prev = state.attempts.get(ip) || { failed_count: 0, locked_until: null };
      const failed_count = prev.failed_count + 1;
      const locked_until = failed_count >= max ? lockoutUntil : prev.locked_until;
      state.attempts.set(ip, { failed_count, locked_until });
      return [{ failed_count, locked_until }];
    }
    if (/^INSERT INTO admin_auth_audit/.test(text)) { state.audit.push(values); return []; }
    if (/^DELETE FROM admin_auth_attempts/.test(text)) { state.attempts.delete(values[0]); return []; }
    throw new Error('fakeLockoutDb: unexpected statement: ' + text);
  };
  state.module = { getDb: () => sql };
  return state;
}

class FakeResponse {
  constructor(body, init = {}) {
    this.body = body;
    this.status = init.status ?? 200;
    this.setCookies = [];
    this.responseHeaders = init.headers || {};
    this.headers = { set: (k, v) => { if (k.toLowerCase() === 'set-cookie') this.setCookies = [v]; }, append: () => {} };
  }
  static json(body, init) { return new FakeResponse(body, init); }
}

const PASSWORD = 'lockout-test-password';
let db; let checks; let route; let lockout; let saved; let warn;

function load() {
  db = fakeLockoutDb();
  checks = { password: 0, sessions: 0 };
  lockout = loadTs(path.join(LIB, 'admin-lockout.ts'), { './db': db.module });
  route = loadTs(path.join(APP, 'api', 'admin', 'auth', 'route.ts'), {
    'next/server': { NextResponse: FakeResponse },
    '@/app/lib/secrets/step-up': { buildFreshClearCookieHeader: () => '' },
    '@/app/lib/admin-auth': {
      verifyAdminPassword: (p) => { checks.password += 1; return p === PASSWORD; },
      buildAdminClearCookieHeader: () => '',
    },
    '@/app/lib/admin-session': {
      issueAdminSession: async () => { checks.sessions += 1; return { token: 'tok' }; },
      buildAdminSessionCookieHeader: (t) => `gatetest_admin_session=${t}`,
      buildAdminSessionClearCookieHeader: () => '',
      revokeCurrentAdminSession: async () => true,
    },
    '@lib/client-ip': { clientIp: () => '203.0.113.9', clientKey: () => '203.0.113.9' },
    '@/app/lib/admin-lockout': lockout,
    '@/app/lib/password-auth-http': { csrfOk: () => true },
  });
}

const login = (password) => route.POST({ headers: new Headers({ 'user-agent': 't' }), json: async () => ({ password }) });

before(() => {
  saved = { P: process.env.GATETEST_ADMIN_PASSWORD, D: process.env.DATABASE_URL };
  process.env.GATETEST_ADMIN_PASSWORD = PASSWORD;
  process.env.DATABASE_URL = 'postgres://fake';
  warn = console.warn;
});
after(() => {
  if (saved.P === undefined) delete process.env.GATETEST_ADMIN_PASSWORD; else process.env.GATETEST_ADMIN_PASSWORD = saved.P;
  if (saved.D === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved.D;
});
beforeEach(() => { ledger.at(1); console.warn = () => {}; load(); });
afterEach(() => { ledger.reset(); console.warn = warn; });

// The 1.5-2.5 s jitter on a wrong password would make this file slow; the timer is shortened here only.
const realSetTimeout = global.setTimeout;
before(() => { global.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, ms > 1000 ? 1 : ms, ...a); });
after(() => { global.setTimeout = realSetTimeout; });

describe('schema current: the lockout works (control)', () => {
  it('a right password signs in and clears the counter', async () => {
    const r = await login(PASSWORD);
    assert.equal(r.status, 200);
    assert.equal(checks.password, 1);
  });

  it('five wrong guesses lock the key out; the sixth is refused 429 WITHOUT comparing the password', async () => {
    for (let i = 0; i < 5; i += 1) assert.equal((await login('wrong')).status, 401);
    assert.equal(checks.password, 5);
    const locked = await login(PASSWORD);
    assert.equal(locked.status, 429, 'even the right password is refused while locked');
    assert.equal(checks.password, 5, 'the password was not compared');
  });
});

describe('schema behind: refuse, say not checked, run nothing', () => {
  it('503 {state:"not_checked"}, zero statements, the password is never checked, no session', async () => {
    ledger.at(0);
    const r = await login(PASSWORD);
    assert.equal(r.status, 503);
    assert.equal(r.body.state, 'not_checked');
    assert.equal(r.responseHeaders['cache-control'], 'no-store');
    assert.deepEqual(db.queries, [], 'zero statements against the lockout tables');
    assert.equal(checks.password, 0, 'the password was not compared');
    assert.equal(checks.sessions, 0);
    assert.equal(r.setCookies.length, 0);
  });

  it('an unreadable ledger is the same refusal', async () => {
    ledger.unreadable();
    const r = await login(PASSWORD);
    assert.equal(r.status, 503);
    assert.equal(r.body.state, 'not_checked');
    assert.equal(checks.password, 0);
  });

  it('checkLockout and recordFailure report checked:false, never "not locked"', async () => {
    ledger.at(0);
    for (const s of [await lockout.checkLockout('k'), await lockout.recordFailure('k', 'ua')]) {
      assert.equal(s.checked, false);
      assert.equal(s.unchecked, 'schema_not_checked');
      assert.equal(s.locked, false);
    }
    ledger.at(1);
    const ok = await lockout.checkLockout('k');
    assert.equal(ok.checked, true, 'control: a current schema answers checked');
  });
});

describe('database fault on the lockout read: fails CLOSED (the fixed defect)', () => {
  it('CONTROL PAIR - healthy: the route reaches the password check; db down: it does not', async () => {
    assert.equal((await login(PASSWORD)).status, 200);
    assert.equal(checks.password, 1);
    load();
    db.fail = true;
    const r = await login(PASSWORD);
    assert.equal(r.status, 503, 'was: locked:false, then the password was compared and a session issued');
    assert.equal(r.body.state, 'unavailable');
    assert.equal(checks.password, 0, 'the password was not compared');
    assert.equal(checks.sessions, 0);
    const wrong = await login('wrong');
    assert.equal(wrong.status, 503, 'a wrong guess is not answered 401 either: nothing was checked');
    assert.equal(checks.password, 0);
  });

  it('a lockout counter that cannot be written refuses the guess as unavailable, not a bare 401', async () => {
    db.failOnInsertAttempt = true;
    const r = await login('wrong');
    assert.equal(r.status, 503);
    assert.equal(r.body.state, 'unavailable');
    db.failOnInsertAttempt = false;
    assert.equal((await login('wrong')).status, 401, 'control: with the write working it is the plain 401');
  });

  it('no DATABASE_URL: the lockout state is unknown, so the login is refused (no session could be issued anyway)', async () => {
    const url = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const r = await login(PASSWORD);
      assert.equal(r.status, 503);
      assert.equal(checks.password, 0);
    } finally { process.env.DATABASE_URL = url; }
  });
});

describe('the lockout module runs no DDL and its tables are in the baseline', () => {
  const src0 = read(path.join(LIB, 'admin-lockout.ts'));
  const baseline = read(path.join(WEB, 'migrations', 'schema', '0001_baseline.sql'));
  it('no CREATE in the module; every statement the module issues is a query', async () => {
    assert.doesNotMatch(src0, /^\s*await sql`\s*CREATE/m);
    assert.doesNotMatch(src0.replace(/\/\*[\s\S]*?\*\//g, ''), /CREATE\s+(TABLE|INDEX)/i);
    await login('wrong');
    await login(PASSWORD);
    assert.ok(db.queries.length > 0 && db.queries.every((t) => !/^(CREATE|ALTER|DROP)\b/i.test(t)));
  });
  it('the baseline defines both tables and the audit index, column for column', () => {
    const src = baseline;
    assert.match(src, /CREATE TABLE IF NOT EXISTS admin_auth_attempts \(\s*ip TEXT PRIMARY KEY,\s*failed_count INTEGER NOT NULL DEFAULT 0,\s*first_failure_at TIMESTAMPTZ,\s*last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\),\s*locked_until TIMESTAMPTZ\s*\)/);
    assert.match(src, /CREATE TABLE IF NOT EXISTS admin_auth_audit \(\s*id BIGSERIAL PRIMARY KEY,\s*ts TIMESTAMPTZ NOT NULL DEFAULT NOW\(\),\s*ip TEXT,\s*result TEXT NOT NULL,\s*user_agent TEXT\s*\)/);
    assert.match(src, /CREATE INDEX IF NOT EXISTS admin_auth_audit_ts_idx ON admin_auth_audit\(ts DESC\)/);
  });
});
