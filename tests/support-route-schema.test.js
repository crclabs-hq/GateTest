'use strict';

// The support tables belong to the migration runner (ADR-003 stage 3b). The routes that reach them
// answer 503 not_checked when the schema is behind or the ledger is unreadable: never a 500 that
// reads as an outage of the code, never an empty 200. Control pair per route: current proceeds.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadControl } = require('./control-harness');
const ledger = require('./helpers/schema-ledger');
const { supportSql } = require('./helpers/support-sql');

const ENV_KEYS = ['DATABASE_URL', 'SESSION_SECRET', 'GATETEST_SUPPORT_AGENT_ENABLED'];
let saved;
beforeEach(() => {
  ledger.at(1);
  saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.DATABASE_URL = 'postgres://fixture-not-real/x'; // gluecron:allow-secret
  process.env.SESSION_SECRET = 'test-session-secret-not-real'; // gluecron:allow-secret
  process.env.GATETEST_SUPPORT_AGENT_ENABLED = '1';
});
afterEach(() => {
  ledger.reset();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

function counted() {
  const inner = supportSql();
  const box = { seen: 0 };
  const sql = Object.assign((...a) => { box.seen += 1; return inner(...a); }, inner);
  return { sql, box };
}

function loadAdmin(sql) {
  return loadControl('app/api/admin/support/route.ts', {
    'lib/db.ts': { getDb: () => sql },
    'lib/admin-guard.ts': { requireAdminRouteAsync: async () => null, adminLoginOfAsync: async () => 'admin' },
  });
}
const adminReq = { headers: new Map(), json: async () => ({ model: 'on' }) };

describe('/api/admin/support schema gate', () => {
  it('GET: current schema reports; behind or unreadable is 503 not_checked with zero statements', async () => {
    const ok = counted();
    assert.equal((await loadAdmin(ok.sql).GET(adminReq)).status, 200);
    for (const arm of [() => ledger.at(0), () => ledger.unreadable()]) {
      arm();
      const c = counted();
      const r = await loadAdmin(c.sql).GET(adminReq);
      assert.equal(r.status, 503);
      assert.equal(r.body.state, 'not_checked');
      assert.equal(r.body.ok, false);
      assert.equal(c.box.seen, 0);
    }
  });

  it('POST: current schema sets the control; behind is 503 not_checked and the control is not written', async () => {
    const ok = counted();
    const done = await loadAdmin(ok.sql).POST(adminReq);
    assert.equal(done.status, 200);
    assert.equal(done.body.model, 'on');
    ledger.at(0);
    const c = counted();
    const r = await loadAdmin(c.sql).POST(adminReq);
    assert.equal(r.status, 503);
    assert.equal(r.body.state, 'not_checked');
    assert.equal(c.box.seen, 0);
    assert.equal(c.sql.state.controls.size, 0);
  });
});

function loadChat(sql) {
  return loadControl('app/api/chat/route.ts', {
    'lib/db.ts': { getDb: () => sql },
    'lib/password-auth-http.ts': { csrfOk: () => false },
    'lib/verified-account.ts': { accountFromToken: () => ({ state: 'signed_out' }) }, // no cookie in these requests
  });
}
const chatReq = () => ({
  json: async () => ({ message: 'how do I cancel my plan?' }),
  headers: { get: () => null },
  cookies: { get: () => undefined },
});

describe('/api/chat schema gate', () => {
  it('schema behind or unreadable: 503 not_checked, nothing stored; control: a current schema answers (not 503, not 500)', async () => {
    for (const arm of [() => ledger.at(0), () => ledger.unreadable()]) {
      arm();
      const c = counted();
      const r = await loadChat(c.sql).POST(chatReq());
      assert.equal(r.status, 503);
      assert.equal(r.body.state, 'not_checked');
      assert.equal(c.box.seen, 0);
    }
    ledger.at(1);
    const c = counted();
    const r = await loadChat(c.sql).POST(chatReq());
    assert.notEqual(r.status, 503);
    assert.notEqual(r.status, 500);
    assert.ok(c.box.seen > 0, 'positive control: a current schema reaches the store');
  });
});

function loadRating(sql) {
  return loadControl('app/api/chat/rating/route.ts', {
    'lib/db.ts': { getDb: () => sql },
    'lib/password-auth-http.ts': { csrfOk: () => false },
    'lib/verified-account.ts': { accountFromToken: () => ({ state: 'signed_out' }) }, // no cookie in these requests
  });
}
const ratingReq = () => ({ json: async () => ({ conversationId: 'sc_AAAAAAAAAAAAAAAAAAAAAA', rating: 'up' }), headers: { get: () => null }, cookies: { get: () => undefined } });

describe('/api/chat/rating schema gate', () => {
  it('schema behind or unreadable: 503 not_checked with zero statements; control: a current schema reaches the store', async () => {
    for (const arm of [() => ledger.at(0), () => ledger.unreadable()]) {
      arm();
      const c = counted();
      const r = await loadRating(c.sql).POST(ratingReq());
      assert.equal(r.status, 503);
      assert.equal(r.body.state, 'not_checked');
      assert.equal(c.box.seen, 0);
    }
    ledger.at(1);
    const c = counted();
    const r = await loadRating(c.sql).POST(ratingReq());
    assert.notEqual(r.status, 503);
    assert.notEqual(r.status, 500);
    assert.ok(c.box.seen > 0, 'positive control: a current schema reaches the store');
  });
});
