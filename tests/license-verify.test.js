'use strict';

// =============================================================================
// POST /api/v1/license/verify (ADR-011, PR B): key in, entitlements out.
// The verifier and the route run against a REAL local PostgreSQL (store and
// rate-limit counters). Control pairs: every 401 has an active key beside it
// that is accepted; the rate-limit test has the allowed requests before it.
// =============================================================================

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startLocalPg } = require('./helpers/pg-local');
const { loadTsRoute } = require('./helpers/load-ts-route');
const store = require('../website/app/lib/no-slop-gate-store');
const mcpStore = require('../website/app/lib/mcp-subscription-store');
const { authenticateLicenseKey, bearerKey, keyFamily } = require('../website/app/lib/license-verify');
const { dbLimiter } = require('../website/app/lib/db-rate-limit');

const path_ = require('node:path');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');
const ledger = require('./helpers/schema-ledger');
let realAdapter = null;

/** The tables come from the migration runner (ADR-003), exactly as in production; the stores only ask the ledger. */
async function migrate(pg) {
  const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
  const r = await runMigrations(adapter, path_.join(__dirname, '..', 'website', 'migrations', 'schema'));
  if (r.status !== 'applied') throw new Error(`migrations: ${r.status}`);
  realAdapter = adapter;
  gate.useAdapterForTests(adapter);
}

let pg;
before(async () => { pg = startLocalPg(); if (pg.available) await migrate(pg); });
after(() => { gate.useAdapterForTests(null); if (pg && pg.available) pg.stop(); });
const skipNoPg = (t) => {
  if (pg && pg.available) return false;
  t.skip(`NOT CHECKED: ${pg && pg.reason}`);
  return true;
};

const ACME = { stripeCustomerId: 'cus_1', ownerScope: 'github.com/acme', email: 'dev@acme.example' };
const mcpKey = () => mcpStore.generateApiKey();

describe('header and key shape (no database needed)', () => {
  it('reads a Bearer key; refuses a missing, wrong-scheme or empty header', () => {
    assert.equal(bearerKey('Bearer abc'), 'abc');
    assert.equal(bearerKey('bearer abc'), 'abc');
    assert.equal(bearerKey('Basic abc'), '');
    assert.equal(bearerKey('Bearer'), '');
    assert.equal(bearerKey(undefined), '');
  });

  it('classifies by shape: gtns_, gtmcp_, anything else is null', () => {
    assert.equal(keyFamily(store.generateApiKey()), 'no-slop');
    assert.equal(keyFamily(mcpKey()), 'mcp');
    assert.equal(keyFamily('gt_live_abc'), null);
    assert.equal(keyFamily('gtmcp_short'), null);
    assert.equal(keyFamily(''), null);
  });

  it('a malformed key is 401 without reaching the database', async () => {
    const fake = () => { throw new Error('the database must not be reached'); };
    const out = await authenticateLicenseKey(fake, 'gtns_short');
    assert.equal(out.status, 401);
    assert.equal(out.body.ok, false);
  });
});

describe('authenticateLicenseKey (real PostgreSQL)', () => {
  it('an active gtns_ key: entitlements [no-slop], the org, no fixed expiry', async (t) => {
    if (skipNoPg(t)) return;
    const k = store.generateApiKey();
    await store.upsertSubscription(pg.sql, { ...ACME, stripeSubscriptionId: 'sub_v1', apiKey: k });
    const out = await authenticateLicenseKey(pg.sql, k);
    assert.equal(out.status, 200);
    assert.deepEqual(out.body, { ok: true, entitlements: ['no-slop'], org: 'github.com/acme', expiresAt: null });
    assert.ok(!JSON.stringify(out.body).includes(k), 'the key is never echoed');
  });

  it('an active gtmcp_ key: valid but with no entitlements (the engine then reports not checked)', async (t) => {
    if (skipNoPg(t)) return;
    const k = mcpKey();
    await mcpStore.upsertMcpSubscription(pg.sql, { stripeSubscriptionId: 'sub_mcp1', apiKey: k, status: 'active', customerEmail: 'm@x.example' });
    const out = await authenticateLicenseKey(pg.sql, k);
    assert.equal(out.status, 200);
    assert.equal(out.body.ok, true);
    assert.deepEqual(out.body.entitlements, []);
    assert.ok(!JSON.stringify(out.body).includes(k));
  });

  it('unknown, canceled and past-due keys of both families are 401 and indistinguishable', async (t) => {
    if (skipNoPg(t)) return;
    const live = store.generateApiKey();
    const dead = store.generateApiKey();
    const due = store.generateApiKey();
    await store.upsertSubscription(pg.sql, { ...ACME, stripeSubscriptionId: 'sub_live', apiKey: live });
    await store.upsertSubscription(pg.sql, { ...ACME, stripeSubscriptionId: 'sub_dead', apiKey: dead });
    await store.upsertSubscription(pg.sql, { ...ACME, stripeSubscriptionId: 'sub_due', apiKey: due });
    await store.setSubscriptionStatus(pg.sql, 'sub_dead', 'canceled');
    await store.setSubscriptionStatus(pg.sql, 'sub_due', 'past_due');
    const mcpDead = mcpKey();
    await mcpStore.upsertMcpSubscription(pg.sql, { stripeSubscriptionId: 'sub_mcp_dead', apiKey: mcpDead, status: 'canceled' });
    assert.equal((await authenticateLicenseKey(pg.sql, live)).status, 200, 'control: the live key is accepted');
    const denied = [
      await authenticateLicenseKey(pg.sql, store.generateApiKey()),
      await authenticateLicenseKey(pg.sql, dead),
      await authenticateLicenseKey(pg.sql, due),
      await authenticateLicenseKey(pg.sql, mcpKey()),
      await authenticateLicenseKey(pg.sql, mcpDead),
    ];
    for (const d of denied) assert.deepEqual(d, { status: 401, body: { ok: false, error: 'invalid or revoked key' } });
  });

  it('a store failure is 503 "not checked", never 401 and never a pass', async () => {
    const broken = () => Promise.reject(new Error('connection refused'));
    for (const k of [store.generateApiKey(), mcpKey()]) {
      const out = await authenticateLicenseKey(broken, k);
      assert.equal(out.status, 503);
      assert.equal(out.body.ok, false);
      assert.match(out.body.error, /not checked/);
    }
  });

  it('control pair: schema current -> the row is read and the key is valid; schema behind -> 503 "not checked", no query, no entitlement', async () => {
    const calls = [];
    const row = { stripe_subscription_id: 's', owner_scope: 'github.com/acme', status: 'active', email: null };
    const sql = (strings) => { calls.push(strings.join('?')); return Promise.resolve([row]); };
    ledger.at(11);
    try {
      for (const k of [store.generateApiKey(), mcpKey()]) assert.equal((await authenticateLicenseKey(sql, k)).status, 200);
      const reads = calls.length;
      assert.ok(reads > 0, 'control: the current schema reaches the table');
      ledger.at(0);
      for (const k of [store.generateApiKey(), mcpKey()]) {
        const out = await authenticateLicenseKey(sql, k);
        assert.equal(out.status, 503, 'behind is not checked, never 401 unpaid and never 200');
        assert.equal(out.body.ok, false);
        assert.match(out.body.error, /not checked/);
        assert.equal(out.body.entitlements, undefined);
      }
      assert.equal(calls.length, reads, 'no query reached the database while the schema was behind');
    } finally { gate.useAdapterForTests(realAdapter); }
  });

  it('answers well inside the 500 ms budget', async (t) => {
    if (skipNoPg(t)) return;
    const k = store.generateApiKey();
    await store.upsertSubscription(pg.sql, { ...ACME, stripeSubscriptionId: 'sub_fast', apiKey: k });
    const t0 = process.hrtime.bigint();
    const out = await authenticateLicenseKey(pg.sql, k);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.equal(out.status, 200);
    // One indexed read. The local psql spawn is far slower than a pooled driver, so this bound is generous.
    assert.ok(ms < 500, `took ${ms.toFixed(0)} ms`);
  });
});

describe('POST /api/v1/license/verify (route, real counters)', () => {
  function loadRoute(perKeyMax) {
    const mocks = {
      'next/server': { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200, headers: init.headers || {} }) } },
      '@/app/lib/db': { getDb: () => pg.sql },
      // The real limiter and the real fixed-window counter, on the test database; only the per-key
      // window is shrunk so the limit can be reached in a few calls.
      '@/app/lib/db-rate-limit': {
        dbLimiter: (o) => dbLimiter({ ...o, getSql: () => pg.sql, preset: o.namespace === 'license-verify-key' ? { windowMs: 60_000, maxRequests: perKeyMax } : o.preset }),
      },
      '@/app/lib/license-verify': require('../website/app/lib/license-verify'),
    };
    return loadTsRoute('app/api/v1/license/verify/route.ts', mocks);
  }
  const req = (auth, ip = '203.0.113.7') => ({
    headers: new Headers({ ...(auth ? { authorization: auth } : {}), 'x-forwarded-for': ip }),
    socket: { remoteAddress: ip },
  });

  it('200 for an active gtns_ key, 401 for no header, a wrong scheme and an unknown key', async (t) => {
    if (skipNoPg(t)) return;
    const route = loadRoute(100);
    const k = store.generateApiKey();
    await store.upsertSubscription(pg.sql, { ...ACME, stripeSubscriptionId: 'sub_route', apiKey: k });
    const ok = await route.POST(req(`Bearer ${k}`, '203.0.113.10'));
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.entitlements, ['no-slop']);
    assert.equal(ok.headers['Cache-Control'], 'no-store');
    assert.ok(!JSON.stringify(ok).includes(k));
    assert.equal((await route.POST(req(undefined, '203.0.113.11'))).status, 401);
    assert.equal((await route.POST(req(`Basic ${k}`, '203.0.113.12'))).status, 401);
    const unknown = await route.POST(req(`Bearer ${store.generateApiKey()}`, '203.0.113.13'));
    assert.equal(unknown.status, 401);
    assert.ok(!JSON.stringify(unknown).includes('gtns_'), 'a rejected key is not echoed');
  });

  it('per-key limit: the first requests pass, the next is 429 with Retry-After, and another key is unaffected', async (t) => {
    if (skipNoPg(t)) return;
    const route = loadRoute(2);
    const a = store.generateApiKey();
    const b = store.generateApiKey();
    await store.upsertSubscription(pg.sql, { ...ACME, stripeSubscriptionId: 'sub_rl_a', apiKey: a });
    await store.upsertSubscription(pg.sql, { ...ACME, stripeSubscriptionId: 'sub_rl_b', apiKey: b });
    assert.equal((await route.POST(req(`Bearer ${a}`, '203.0.113.20'))).status, 200);
    assert.equal((await route.POST(req(`Bearer ${a}`, '203.0.113.21'))).status, 200);
    const limited = await route.POST(req(`Bearer ${a}`, '203.0.113.22'));
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers['Retry-After']) >= 1);
    assert.ok(!JSON.stringify(limited).includes(a));
    assert.equal((await route.POST(req(`Bearer ${b}`, '203.0.113.23'))).status, 200, 'control: a different key has its own window');
  });

  it('per-IP limit: one client over the preset is 429 while a quiet client is served', async (t) => {
    if (skipNoPg(t)) return;
    const route = loadRoute(1000);
    const k = store.generateApiKey();
    await store.upsertSubscription(pg.sql, { ...ACME, stripeSubscriptionId: 'sub_ip', apiKey: k });
    // publicApi is 30 a minute: 30 pass, the 31st is refused.
    const noise = `Bearer ${store.generateApiKey()}`;
    let last;
    for (let i = 0; i < 31; i += 1) last = await route.POST(req(noise, '198.51.100.9'));
    assert.equal(last.status, 429);
    assert.equal((await route.POST(req(`Bearer ${k}`, '198.51.100.10'))).status, 200, 'control: another client is served');
  });
});
