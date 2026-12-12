'use strict';
// GT-C.5 on the REAL route and a real local PostgreSQL: invoice.payment_failed and
// charge.dispute.created are handled, ledgered once, and a replay of the same event id is a no-op.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');

const SECRET = 'whsec_events_fixture';
let pg; let webhook; let realErr; let errors = [];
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
  console.error = (...a) => { errors.push(a); };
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
const id = (s) => `evt_c5_${process.pid}_${s}`;
const rows = async (eid) => pg.sql`SELECT status, attempts FROM stripe_events WHERE event_id = ${eid}`;

describe('GT-C.5 billing events (real route)', () => {
  it('invoice.payment_failed ledgers once; replay is a duplicate no-op', async (t) => {
    if (skip(t)) return;
    const ev = { id: id('inv'), type: 'invoice.payment_failed', created: Math.floor(Date.now() / 1000), data: { object: { id: 'in_c5', subscription: 'sub_c5' } } };
    const first = await webhook.POST(request(ev));
    assert.equal(first.status, 200);
    assert.notEqual(first.body.handled, false, 'handled, not the unhandled acknowledgement');
    const replay = await webhook.POST(request(ev));
    assert.equal(replay.body.duplicate, true);
    const r = await rows(ev.id);
    assert.equal(r.length, 1); assert.equal(r[0].status, 'done'); assert.equal(Number(r[0].attempts), 1);
    const lc = await pg.sql`SELECT status FROM stripe_subscription_lifecycle WHERE stripe_subscription_id = 'sub_c5'`;
    assert.equal(lc[0].status, 'past_due');
  });
  it('charge.dispute.created is ledgered once and surfaced at error level', async (t) => {
    if (skip(t)) return;
    errors = [];
    const ev = { id: id('dp'), type: 'charge.dispute.created', created: Math.floor(Date.now() / 1000), data: { object: { id: 'dp_c5', charge: 'ch_c5', reason: 'fraudulent', amount: 2900, currency: 'usd' } } };
    assert.equal((await webhook.POST(request(ev))).status, 200);
    assert.ok(errors.some((e) => /charge\.dispute\.created/.test(String(e[0]))));
    assert.equal((await webhook.POST(request(ev))).body.duplicate, true);
    assert.equal((await rows(ev.id)).length, 1);
  });
  it('signature stays fail-closed: a wrong secret is 401 and nothing is ledgered', async (t) => {
    if (skip(t)) return;
    const ev = { id: id('bad'), type: 'invoice.payment_failed', created: Math.floor(Date.now() / 1000), data: { object: { subscription: 'sub_bad' } } };
    assert.equal((await webhook.POST(request(ev, 'whsec_wrong'))).status, 401);
    assert.equal((await rows(ev.id)).length, 0);
  });
  it('GT-C.8: a lapsed pack comes back when the subscription is active again; a cancelled one never does', async (t) => {
    if (skip(t)) return;
    const now = Math.floor(Date.now() / 1000);
    await pg.sql`INSERT INTO account_entitlements (account_scope, pack_id, source_sku, stripe_session_id, stripe_subscription_id)
      VALUES ('acct_c8', 'pack_a', 'sku_a', 'cs_c8', 'sub_c8'), ('acct_c8', 'pack_b', 'sku_b', 'addon_si_gone', 'sub_c8'), ('acct_c8', 'pack_c', 'sku_c', 'cs_c8_other', 'sub_c8_other')`;
    const send = async (n, status, type = 'customer.subscription.updated') => {
      const r = await webhook.POST(request({ id: id(`c8_${n}`), type, created: now + n, data: { object: { id: 'sub_c8', status, items: { data: [{ id: 'si_kept' }] } } } }));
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
