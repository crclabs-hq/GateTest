'use strict';
/**
 * /api/admin/mcp-keys, the lost-key path now that only a hash of a hosted MCP key is stored:
 * admin + same-origin + step-up to rotate; the new key is e-mailed to the subscription's own
 * address and is not in the response; the old key stops verifying; the audit row never carries
 * the key. Real PostgreSQL (NOT CHECKED without one).
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const { loadTsRoute, WEB } = require('./helpers/load-ts-route');
const store = require('../website/app/lib/mcp-subscription-store');
const stepUp = require(path.join(WEB, 'app', 'lib', 'secrets', 'step-up.js'));
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://fake';
process.env.GATETEST_ADMIN_PASSWORD = process.env.GATETEST_ADMIN_PASSWORD || 'mcp-keys-test-pw';
const SESSION = 'admin:session-A';
const U = 'https://x.test/api/admin/mcp-keys';
let pg;
before(async () => {
  pg = startLocalPg();
  if (!pg.available) return;
  const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
  assert.equal((await runMigrations(adapter, path.join(__dirname, '..', 'website', 'migrations', 'schema'))).status, 'applied');
  gate.useAdapterForTests(adapter);
});
after(() => { gate.useAdapterForTests(null); if (pg && pg.available) pg.stop(); });
const skip = (t) => { if (pg && pg.available) return false; t.skip(`NOT CHECKED: ${pg && pg.reason}`); return true; };

const response = (body, init = {}) => ({ status: init.status ?? 200, body, headers: { get: () => undefined } });
const nextServer = { NextResponse: { json: response }, NextRequest: class {} };
const token = () => stepUp.mintFreshToken(stepUp.freshKey(process.env), SESSION, Date.now()).token;
const req = (method, { fresh, body } = {}) => ({
  method, url: U, headers: new Headers(), json: async () => body,
  cookies: { get: (n) => (fresh && n === stepUp.FRESH_COOKIE_NAME ? { name: n, value: fresh } : undefined) },
});

function route(state, audits, mails) {
  const guard = loadTsRoute('app/lib/admin-guard.ts', {
    'next/server': nextServer,
    './admin-auth': { isAdminRequestAsync: async () => state.admin },
    './admin-session': { getAdminLoginFromCookiesAsync: async () => (state.admin ? 'craig' : null), adminStepUpBindingAsync: async () => SESSION },
    './password-auth-http': { csrfOk: () => state.sameOrigin },
  });
  return loadTsRoute('app/api/admin/mcp-keys/route.ts', {
    'next/server': nextServer,
    '@/app/lib/admin-guard': guard,
    '@/app/lib/db': { getDb: () => pg.sql },
    '@/app/lib/digest-mailer': { sendApiKeyEmail: async (m) => { mails.push(m); return { ok: state.mailOk !== false }; } },
    '@/app/lib/secrets/http': {
      actorOfAsync: async () => ({ actor: 'github:craig', ip: '1.2.3.4' }),
      openStore: () => ({}),
      auditQuietly: async (_s, e) => { audits.push(e); },
    },
  });
}

describe('rotate an MCP key (admin)', () => {
  it('not admin 401, cross-origin 403, no step-up 403: nothing rotated', async (t) => {
    if (skip(t)) return;
    const k = store.generateApiKey();
    await store.upsertMcpSubscription(pg.sql, { stripeSubscriptionId: 'sub_r1', apiKey: k, customerEmail: 'c@acme.example' });
    const a = []; const m = [];
    const body = { subscriptionId: 'sub_r1' };
    assert.equal((await route({ admin: false, sameOrigin: true }, a, m).POST(req('POST', { fresh: token(), body }))).status, 401);
    assert.equal((await route({ admin: true, sameOrigin: false }, a, m).POST(req('POST', { fresh: token(), body }))).status, 403);
    assert.equal((await route({ admin: true, sameOrigin: true }, a, m).POST(req('POST', { body }))).status, 403);
    assert.deepEqual([a, m], [[], []]);
    assert.ok(await store.findByApiKey(pg.sql, k), 'the old key still works');
  });

  it('control: admin + same-origin + step-up rotates, e-mails the new key, never returns or audits it', async (t) => {
    if (skip(t)) return;
    const k = store.generateApiKey();
    await store.upsertMcpSubscription(pg.sql, { stripeSubscriptionId: 'sub_r2', apiKey: k, customerEmail: 'c@acme.example' });
    const a = []; const m = [];
    const r = route({ admin: true, sameOrigin: true }, a, m);
    const res = await r.POST(req('POST', { fresh: token(), body: { subscriptionId: 'sub_r2' } }));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.delivered, true);
    assert.equal(m.length, 1);
    assert.equal(m[0].to, 'c@acme.example');
    assert.equal(await store.findByApiKey(pg.sql, k), null, 'the old key is invalid');
    assert.ok(await store.findByApiKey(pg.sql, m[0].apiKey), 'the e-mailed key works');
    assert.ok(!JSON.stringify(res.body).includes(m[0].apiKey));
    assert.ok(!JSON.stringify(a).includes(m[0].apiKey));
    assert.equal(a[0].action, 'mcp_key_rotate');
    assert.ok((await pg.sql`SELECT key_emailed_at FROM mcp_subscriptions WHERE stripe_subscription_id = 'sub_r2'`)[0].key_emailed_at);
    assert.equal((await r.POST(req('POST', { fresh: token(), body: { subscriptionId: 'sub_nope' } }))).status, 404);
  });

  it('a refused e-mail returns the key once (502) so support can deliver it; the list never shows a key', async (t) => {
    if (skip(t)) return;
    await store.upsertMcpSubscription(pg.sql, { stripeSubscriptionId: 'sub_r3', apiKey: store.generateApiKey(), customerEmail: 'c@acme.example' });
    const r = route({ admin: true, sameOrigin: true, mailOk: false }, [], []);
    const res = await r.POST(req('POST', { fresh: token(), body: { subscriptionId: 'sub_r3' } }));
    assert.equal(res.status, 502);
    assert.equal(res.body.delivered, false);
    assert.ok(await store.findByApiKey(pg.sql, res.body.plaintext_key));
    const listed = await r.GET(req('GET'));
    assert.ok(!JSON.stringify(listed.body).includes(res.body.plaintext_key));
  });
});
