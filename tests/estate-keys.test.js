'use strict';
/**
 * Complimentary estate keys (Craig 2026-11-05): issued from /admin without
 * Stripe, verified exactly like a paid No-Slop key, revocable, audited, and
 * the key value appears only in the issuing response.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const { loadTsRoute, WEB } = require('./helpers/load-ts-route');
const store = require('../website/app/lib/no-slop-gate-store');
const { authenticateLicenseKey } = require('../website/app/lib/license-verify');
const stepUp = require(path.join(WEB, 'app', 'lib', 'secrets', 'step-up.js'));

const path_ = require('node:path');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');

/** The tables come from the migration runner (ADR-003), exactly as in production; the stores only ask the ledger. */
async function migrate(pg) {
  const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
  const r = await runMigrations(adapter, path_.join(__dirname, '..', 'website', 'migrations', 'schema'));
  if (r.status !== 'applied') throw new Error(`migrations: ${r.status}`);
  gate.useAdapterForTests(adapter);
}

let pg;
before(async () => { pg = startLocalPg(); if (pg.available) await migrate(pg); });
after(() => { gate.useAdapterForTests(null); if (pg && pg.available) pg.stop(); });
const skip = (t) => { if (pg && pg.available) return false; t.skip(`NOT CHECKED: ${pg && pg.reason}`); return true; };

describe('store: complimentary keys (real PostgreSQL)', () => {
  it('issue -> verify gives [no-slop] and the org; list is masked; revoke -> invalid; a paid key is unaffected', async (t) => {
    if (skip(t)) return;
    const paid = store.generateApiKey();
    await store.upsertSubscription(pg.sql, { stripeSubscriptionId: 'sub_paid', ownerScope: 'zoobicon', apiKey: paid });
    const k = await store.issueComplimentary(pg.sql, { org: 'zoobicon', label: 'Zoobicon prod', issuedBy: 'github:craig' });
    assert.match(k.apiKey, /^gtns_[0-9a-f]{64}$/);
    const ok = await authenticateLicenseKey(pg.sql, k.apiKey);
    assert.deepEqual(ok.body, { ok: true, entitlements: ['no-slop'], org: 'github.com/zoobicon', expiresAt: null });
    const listed = await store.listComplimentary(pg.sql);
    assert.equal(listed.length, 1, 'the paid key is not listed');
    assert.equal(listed[0].source, 'complimentary');
    assert.equal(listed[0].status, 'active');
    assert.ok(!JSON.stringify(listed).includes(k.apiKey) && !JSON.stringify(listed).includes(store.hashApiKey(k.apiKey)));
    assert.equal(await store.revokeComplimentary(pg.sql, k.id), true);
    assert.equal((await authenticateLicenseKey(pg.sql, k.apiKey)).status, 401);
    assert.equal((await store.listComplimentary(pg.sql))[0].status, 'revoked');
    assert.equal((await authenticateLicenseKey(pg.sql, paid)).status, 200, 'control: paid key still valid');
    assert.equal(await store.revokeComplimentary(pg.sql, 'sub_paid'), false, 'a paid subscription cannot be revoked here');
    assert.equal((await authenticateLicenseKey(pg.sql, paid)).status, 200);
  });

  it('refuses a bad org and an empty label', async () => {
    const sql = () => Promise.resolve([]);
    await assert.rejects(store.issueComplimentary(sql, { org: 'bad org!', label: 'x' }), /valid org/);
    await assert.rejects(store.issueComplimentary(sql, { org: 'zoobicon', label: ' ' }), /label/);
  });
});

describe('route /api/admin/estate-keys', () => {
  process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://fake';
  process.env.GATETEST_ADMIN_PASSWORD = process.env.GATETEST_ADMIN_PASSWORD || 'estate-keys-test-pw';
  const SESSION = 'admin:session-A';
  const response = (body, init = {}) => ({ status: init.status ?? 200, body, headers: { get: () => undefined } });
  const nextServer = { NextResponse: { json: response }, NextRequest: class {} };
  const token = () => stepUp.mintFreshToken(stepUp.freshKey(process.env), SESSION, Date.now()).token;

  function route(state, audits, logs) {
    const gate = loadTsRoute('app/lib/admin-guard.ts', {
      'next/server': nextServer,
      './admin-auth': { isAdminRequestAsync: async () => state.admin },
      './admin-session': { getAdminLoginFromCookiesAsync: async () => (state.admin ? 'craig' : null), adminStepUpBindingAsync: async () => SESSION },
      './password-auth-http': { csrfOk: () => state.sameOrigin },
    });
    const sql = () => Promise.resolve([]);
    return loadTsRoute('app/api/admin/estate-keys/route.ts', {
      'next/server': nextServer,
      '@/app/lib/admin-guard': gate,
      '@/app/lib/db': { getDb: () => sql },
      '@/app/lib/secrets/http': {
        actorOfAsync: async () => ({ actor: 'github:craig', ip: '1.2.3.4' }),
        openStore: () => ({}),
        auditQuietly: async (_s, e) => { audits.push(e); logs.push(JSON.stringify(e)); },
      },
    });
  }
  const req = (method, url, { fresh, body } = {}) => ({
    method, url, headers: new Headers(), json: async () => body,
    cookies: { get: (n) => (fresh && n === stepUp.FRESH_COOKIE_NAME ? { name: n, value: fresh } : undefined) },
  });
  const U = 'https://x.test/api/admin/estate-keys';

  it('not admin: 401 on every method, nothing issued', async () => {
    const a = []; const r = route({ admin: false, sameOrigin: true }, a, []);
    assert.equal((await r.GET(req('GET', U))).status, 401);
    assert.equal((await r.POST(req('POST', U, { fresh: token(), body: { org: 'zoobicon', label: 'z' } }))).status, 401);
    assert.equal((await r.DELETE(req('DELETE', `${U}?id=complimentary:x`, { fresh: token() }))).status, 401);
    assert.deepEqual(a, []);
  });

  it('cross-origin write refused 403; no step-up refused 403; control: admin + same-origin + step-up issues', async () => {
    const a = [];
    const body = { org: 'zoobicon', label: 'Zoobicon prod' };
    const cross = await route({ admin: true, sameOrigin: false }, a, []).POST(req('POST', U, { fresh: token(), body }));
    assert.equal(cross.status, 403); assert.equal(cross.body.error, 'cross_origin');
    const nostep = await route({ admin: true, sameOrigin: true }, a, []).POST(req('POST', U, { body }));
    assert.equal(nostep.status, 403); assert.equal(nostep.body.error, 'step_up_required');
    assert.deepEqual(a, []);
    const good = await route({ admin: true, sameOrigin: true }, a, []).POST(req('POST', U, { fresh: token(), body }));
    assert.equal(good.status, 200, JSON.stringify(good.body));
    assert.match(good.body.plaintext_key, /^gtns_[0-9a-f]{64}$/);
  });

  it('writes an audit row and the key value never reaches the audit entry', async () => {
    const audits = []; const logs = [];
    const r = route({ admin: true, sameOrigin: true }, audits, logs);
    const res = await r.POST(req('POST', U, { fresh: token(), body: { org: 'zoobicon', label: 'z' } }));
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, 'estate_key_issue');
    assert.ok(!logs.join('').includes(res.body.plaintext_key));
    assert.equal((await r.POST(req('POST', U, { fresh: token(), body: { org: 'bad org!', label: 'z' } }))).status, 400);
    assert.equal(audits.length, 1, 'a refused request writes no issue row');
  });
});
