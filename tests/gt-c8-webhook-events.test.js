'use strict';
// GT-C.8: pack entitlements follow the Stripe subscription. The handler cases run on fakes; the
// lapse/restore case runs the REAL webhook route against a real local PostgreSQL.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');
const { handleBillingEvent } = require('../website/app/lib/stripe-webhook-events');

const SECRET = 'whsec_packs_fixture';
let pg; let webhook; let realErr;
before(async () => {
  pg = startLocalPg();
  if (!pg.available) return;
  const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
  assert.equal((await runMigrations(adapter, path.join(__dirname, '..', 'website', 'migrations', 'schema'))).status, 'applied');
  gate.useAdapterForTests(adapter);
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  const NextResponse = { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) };
  webhook = loadTsRoute('app/api/stripe-webhook/route.ts', {
    'next/server': { NextResponse, after: () => {} },
    '../../lib/scan-executor': { runScanJob: async () => { throw new Error('no scan'); } },
    '../../lib/server-spend-guard': { withPaidRun: async (_p, fn) => fn() },
    '../../lib/db': { getDb: () => pg.sql },
    '@/app/lib/db': { getDb: () => pg.sql },
    '@/app/lib/digest-mailer': { sendApiKeyEmail: async () => ({ ok: true }) },
  });
  realErr = console.error;
  console.error = () => {}; // the route logs each lapse; the assertions read the rows instead
});
after(() => {
  gate.useAdapterForTests(null);
  delete process.env.STRIPE_WEBHOOK_SECRET;
  if (realErr) console.error = realErr;
  if (pg && pg.available) pg.stop();
});
const skip = (t) => { if (pg && pg.available) return false; t.skip(`NOT CHECKED: ${pg && pg.reason}`); return true; };
function request(event, secret = SECRET) {
  const t = Math.floor(Date.now() / 1000); const text = JSON.stringify(event);
  return { text: async () => text, headers: new Headers({ 'stripe-signature': `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${text}`).digest('hex')}` }) };
}
const id = (s) => `evt_c8_${process.pid}_${s}`;

describe('GT-C.8 pack sync on the real webhook route', () => {
  it('a lapsed pack comes back when the subscription is active again; a cancelled one never does', async (t) => {
    if (skip(t)) return;
    const now = Math.floor(Date.now() / 1000);
    await pg.sql`INSERT INTO account_entitlements (account_scope, pack_id, source_sku, stripe_session_id, stripe_subscription_id)
      VALUES ('acct_c8', 'pack_a', 'sku_a', 'cs_c8', 'sub_c8'), ('acct_c8', 'pack_b', 'sku_b', 'addon_si_gone', 'sub_c8'), ('acct_c8', 'pack_c', 'sku_c', 'cs_c8_other', 'sub_c8_other')`;
    const send = async (n, status, type = 'customer.subscription.updated') => {
      const r = await webhook.POST(request({ id: id(`pk_${n}`), type, created: now + n, data: { object: { id: 'sub_c8', status, items: { data: [{ id: 'si_kept' }] } } } }));
      assert.equal(r.status, 200);
      const got = await pg.sql`SELECT pack_id, status, revoked_reason FROM account_entitlements WHERE account_scope = 'acct_c8' ORDER BY pack_id`;
      return got.map((x) => `${x.pack_id}:${x.status}:${x.revoked_reason}`);
    };
    const other = 'pack_c:active:null';
    assert.deepEqual(await send(1, 'unpaid'), ['pack_a:revoked:lapsed', 'pack_b:revoked:lapsed', other]);
    assert.deepEqual(await send(2, 'active'), ['pack_a:active:null', 'pack_b:revoked:lapsed', other], 'an add-on whose item left the subscription stays off');
    assert.deepEqual(await send(3, 'canceled', 'customer.subscription.deleted'), ['pack_a:revoked:null', 'pack_b:revoked:null', other]);
    assert.deepEqual(await send(4, 'active'), ['pack_a:revoked:null', 'pack_b:revoked:null', other], 'control: a final cancellation is never restored');
  });
});

function deps(over = {}) {
  const calls = { lifecycle: [], sets: [], warn: [], error: [] };
  return {
    calls,
    ledger: { recordLifecycle: async (_s, e) => { calls.lifecycle.push(e); return over.fresh !== false; } },
    sql: {},
    setters: { continuous: async (_s, id, st) => calls.sets.push(['a', id, st]), mcp: async (_s, id, st) => calls.sets.push(['b', id, st]), noSlop: async (_s, id, st) => calls.sets.push(['c', id, st]) },
    log: { warn: (...a) => calls.warn.push(a), error: (...a) => calls.error.push(a) },
  };
}
const invoiceEvt = (sub) => ({ id: 'evt_inv1', type: 'invoice.payment_failed', created: 1800000000,
  data: { object: { id: 'in_1', object: 'invoice', subscription: sub, amount_due: 4900 } } });

describe('GT-C.8 pack sync in the billing handler', () => {
  it('pack sync gets the raw Stripe status and item ids; a failed invoice never reaches it', async () => {
    const d = deps(); const packs = [];
    d.setters.syncPacks = async (a) => { packs.push([a.subscriptionId, a.rawStatus, a.deleted, a.itemIds]); return true; };
    const sub = (type, status, items) => handleBillingEvent({ id: 'e', type, created: 5, data: { object: { id: 'sub_p', status, ...(items && { items: { data: items } }) } } }, d);
    await sub('customer.subscription.updated', 'active', [{ id: 'si_1' }, { id: 'si_2' }]);
    await sub('customer.subscription.updated', 'unpaid');
    await sub('customer.subscription.deleted', 'canceled');
    assert.deepEqual(packs, [['sub_p', 'active', false, ['si_1', 'si_2']], ['sub_p', 'unpaid', false, undefined], ['sub_p', 'canceled', true, undefined]]);
    await handleBillingEvent(invoiceEvt('sub_p'), d);
    assert.equal(packs.length, 3, 'control: invoice.payment_failed leaves packs alone');
  });
  it('a failed pack sync answers 500 so Stripe retries; a stale event never syncs', async () => {
    const e = { id: 'e', type: 'customer.subscription.updated', created: 5, data: { object: { id: 'sub_p', status: 'active' } } };
    const d = deps();
    d.setters.syncPacks = async () => false;
    const r = await handleBillingEvent(e, d);
    assert.equal(r.status, 500);
    assert.equal(r.body.error, 'entitlement_sync_failed');
    const stale = deps({ fresh: false });
    stale.setters.syncPacks = async () => { throw new Error('must not run'); };
    assert.equal((await handleBillingEvent(e, stale)).status, 200);
  });
});
