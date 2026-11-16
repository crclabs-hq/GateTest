'use strict';

// =============================================================================
// The No-Slop Gate purchase end to end (ADR-011, PR B), on a REAL local
// PostgreSQL: checkout builder -> a signed Stripe webhook (the REAL route,
// real signature check) -> subscription row + issued key + key e-mail ->
// POST /api/v1/license/verify with the e-mailed key -> cancel -> 401.
// Control pairs: a forged signature, an MCP/other-product session, a failed
// e-mail (Stripe must retry), and the retry that must not rotate a delivered key.
// =============================================================================

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startLocalPg } = require('./helpers/pg-local');

const WEBHOOK_SECRET = 'whsec_test_fixture';
const sent = [];
let mailMode = 'ok';

// The fulfilment code requires the mailer by path: answer it with a recorder so no mail leaves the machine.
const mailerPath = require.resolve('../website/app/lib/no-slop-gate-mailer');
require.cache[mailerPath] = {
  id: mailerPath, filename: mailerPath, loaded: true, children: [], paths: [],
  exports: {
    sendNoSlopKeyEmail: async (m) => {
      if (mailMode === 'fail') return { ok: false, error: 'provider down' };
      sent.push(m);
      return { ok: true, id: `m${sent.length}` };
    },
  },
};

const { loadTsRoute } = require('./helpers/load-ts-route');
const { buildCheckoutParams } = require('../website/app/lib/no-slop-gate-checkout');
const { isNoSlopSession } = require('../website/app/lib/no-slop-gate-fulfilment');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');

let pg;
let webhook;
let verify;

before(async () => {
  pg = startLocalPg();
  if (!pg.available) return;
  // The schema comes from the migration runner (ADR-003): the store asks the ledger, creates nothing.
  const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
  assert.equal((await runMigrations(adapter, require('node:path').join(__dirname, '..', 'website', 'migrations', 'schema'))).status, 'applied');
  gate.useAdapterForTests(adapter);
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
  const NextResponse = { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) };
  webhook = loadTsRoute('app/api/stripe-webhook/route.ts', {
    'next/server': { NextResponse, after: () => {} },
    '../../lib/scan-executor': { runScanJob: async () => { throw new Error('a scan must not run for a subscription'); } },
    '../../lib/server-spend-guard': { withPaidRun: async (_p, fn) => fn() },
    '../../lib/db': { getDb: () => pg.sql },
    '@/app/lib/db': { getDb: () => pg.sql },
  });
  verify = loadTsRoute('app/api/v1/license/verify/route.ts', {
    'next/server': { NextResponse },
    '@/app/lib/db': { getDb: () => pg.sql },
    '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }), limiter: { check: async () => ({ allowed: true, resetMs: 0 }) } }) },
    '@/app/lib/license-verify': require('../website/app/lib/license-verify'),
  });
});
after(() => {
  gate.useAdapterForTests(null);
  delete process.env.STRIPE_WEBHOOK_SECRET;
  if (pg && pg.available) pg.stop();
});
const skipNoPg = (t) => {
  if (pg && pg.available) return false;
  t.skip(`NOT CHECKED: ${pg && pg.reason}`);
  return true;
};

function signed(event, secret = WEBHOOK_SECRET) {
  const payload = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
  return { text: async () => payload, headers: new Headers({ 'stripe-signature': `t=${t},v1=${v1}` }) };
}
const completed = (over = {}) => ({
  type: 'checkout.session.completed',
  data: { object: {
    id: 'cs_test_1', mode: 'subscription', subscription: 'sub_e2e', customer: 'cus_e2e',
    customer_details: { email: 'dev@acme.example' },
    metadata: { product: 'no-slop-gate', owner: 'github.com/acme', email: 'dev@acme.example' },
    ...over,
  } },
});
const lifecycle = (type, subId, status) => ({ type, data: { object: { id: subId, status } } });
const verifyReq = (key) => ({ headers: new Headers({ authorization: `Bearer ${key}`, 'x-forwarded-for': '203.0.113.50' }) });

describe('checkout parameters match what the webhook reads', () => {
  it('the metadata the builder sets is what makes a completed session a No-Slop Gate purchase', () => {
    const f = new URLSearchParams(buildCheckoutParams({ ownerScope: 'github.com/acme', email: 'dev@acme.example' }));
    const session = { metadata: { product: f.get('metadata[product]'), owner: f.get('metadata[owner]') } };
    assert.equal(isNoSlopSession(session), true);
    assert.equal(session.metadata.owner, 'github.com/acme');
    assert.equal(isNoSlopSession({ metadata: { product: 'mcp' } }), false, 'control: another product is not');
  });
});

describe('the Stripe webhook for the No-Slop Gate (real route, real PostgreSQL)', () => {
  it('a forged signature is 401 and creates nothing (control: the signed event below is accepted)', async (t) => {
    if (skipNoPg(t)) return;
    const res = await webhook.POST(signed(completed({ subscription: 'sub_forged' }), 'whsec_wrong'));
    assert.equal(res.status, 401);
    assert.equal(sent.length, 0);
    const rows = await pg.sql`SELECT 1 AS n FROM information_schema.tables WHERE table_name = 'no_slop_gate_subscriptions'`;
    if (rows.length) assert.equal((await pg.sql`SELECT * FROM no_slop_gate_subscriptions WHERE stripe_subscription_id = ${'sub_forged'}`).length, 0);
  });

  it('completed: row created, key issued and e-mailed once, the e-mailed key verifies with the entitlement', async (t) => {
    if (skipNoPg(t)) return;
    const res = await webhook.POST(signed(completed()));
    assert.equal(res.status, 200);
    assert.equal(res.body.product, 'no-slop-gate');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'dev@acme.example');
    assert.equal(sent[0].owner, 'github.com/acme');
    const key = sent[0].apiKey;
    assert.match(key, /^gtns_[0-9a-f]{64}$/);
    const [row] = await pg.sql`SELECT * FROM no_slop_gate_subscriptions WHERE stripe_subscription_id = ${'sub_e2e'}`;
    assert.equal(row.status, 'active');
    assert.equal(row.owner_scope, 'github.com/acme');
    assert.ok(row.key_emailed_at, 'delivery is recorded');
    assert.ok(!JSON.stringify(row).includes(key), 'the database holds no copy of the key');
    const v = await verify.POST(verifyReq(key));
    assert.equal(v.status, 200);
    assert.deepEqual(v.body, { ok: true, entitlements: ['no-slop'], org: 'github.com/acme', expiresAt: null });
  });

  it('a Stripe retry of the same event after delivery sends nothing and keeps the key', async (t) => {
    if (skipNoPg(t)) return;
    const before = sent.length;
    const keyBefore = sent[0].apiKey;
    const res = await webhook.POST(signed(completed()));
    assert.equal(res.status, 200);
    assert.equal(res.body.note, 'already_delivered');
    assert.equal(sent.length, before);
    assert.equal((await verify.POST(verifyReq(keyBefore))).status, 200, 'the delivered key still works');
  });

  it('subscription.updated to past_due suspends the key; back to active restores it', async (t) => {
    if (skipNoPg(t)) return;
    const key = sent[0].apiKey;
    assert.equal((await webhook.POST(signed(lifecycle('customer.subscription.updated', 'sub_e2e', 'past_due')))).status, 200);
    assert.equal((await verify.POST(verifyReq(key))).status, 401);
    assert.equal((await webhook.POST(signed(lifecycle('customer.subscription.updated', 'sub_e2e', 'active')))).status, 200);
    assert.equal((await verify.POST(verifyReq(key))).status, 200);
  });

  it('subscription.deleted revokes the key for good; a late updated/active event does not revive it', async (t) => {
    if (skipNoPg(t)) return;
    const key = sent[0].apiKey;
    assert.equal((await webhook.POST(signed(lifecycle('customer.subscription.deleted', 'sub_e2e', 'canceled')))).status, 200);
    const gone = await verify.POST(verifyReq(key));
    assert.equal(gone.status, 401);
    assert.ok(!JSON.stringify(gone).includes(key));
    await webhook.POST(signed(lifecycle('customer.subscription.updated', 'sub_e2e', 'active')));
    assert.equal((await verify.POST(verifyReq(key))).status, 401, 'canceled is terminal');
  });

  it('a failed key e-mail is 500 (Stripe retries) and the retry delivers a working key', async (t) => {
    if (skipNoPg(t)) return;
    const ev = completed({ id: 'cs_test_2', subscription: 'sub_mailfail', customer: 'cus_2' });
    mailMode = 'fail';
    const failed = await webhook.POST(signed(ev));
    mailMode = 'ok';
    assert.equal(failed.status, 500);
    assert.equal(failed.body.error, 'key_email_failed');
    const count = sent.length;
    const retry = await webhook.POST(signed(ev));
    assert.equal(retry.status, 200);
    assert.equal(sent.length, count + 1);
    assert.equal((await verify.POST(verifyReq(sent[sent.length - 1].apiKey))).status, 200);
  });

  it('a session with no owner is acked without a row; another product is not touched (controls)', async (t) => {
    if (skipNoPg(t)) return;
    const count = sent.length;
    const noOwner = await webhook.POST(signed(completed({ id: 'cs_3', subscription: 'sub_noowner', metadata: { product: 'no-slop-gate' } })));
    assert.equal(noOwner.status, 200);
    assert.equal(noOwner.body.note, 'missing_owner');
    assert.equal((await pg.sql`SELECT * FROM no_slop_gate_subscriptions WHERE stripe_subscription_id = ${'sub_noowner'}`).length, 0);
    assert.equal(sent.length, count, 'nothing was e-mailed');
    // A session for another product never enters the No-Slop path: product != no-slop-gate.
    assert.equal(isNoSlopSession({ metadata: { tier: 'mcp' } }), false);
    assert.equal(isNoSlopSession({ metadata: { product: 'no-slop-gate' } }), true);
  });
});
