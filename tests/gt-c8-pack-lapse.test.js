'use strict';
/**
 * GT-C.8: pack access follows the subscription lifecycle (website/app/lib/pack-lapse.js, migration 0027), on real PostgreSQL
 * (each test reports NOT CHECKED when no local Postgres can start). `deliver` plays the webhook's part: it records the
 * lifecycle row first (the real stripe-event-ledger.js) and calls syncPackAccess only for a fresh event. The webhook's own
 * wiring is covered by tests/stripe-webhook-events.test.js. Stripe-shaped statuses only; no network, no keys.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { startLocalPg } = require('./helpers/pg-local');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');
const ledger = require('../website/app/lib/stripe-event-ledger');
const store = require('../website/app/lib/account-entitlements-store');
const { syncPackAccess } = require('../website/app/lib/pack-lapse');

const quiet = { error() {} };

describe('syncPackAccess (real PostgreSQL)', () => {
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

  const grant = (account, packId, sub, session = `cs_${account}_${packId}`) => store.grantEntitlement(pg.sql, { accountScope: account, packId, sourceSku: 'agency-wp', stripeSessionId: session, stripeSubscriptionId: sub });
  const rows = (account) => pg.sql`SELECT pack_id, status, revoked_reason FROM account_entitlements WHERE account_scope = ${account} ORDER BY pack_id`;
  const state = async (account) => Object.fromEntries((await rows(account)).map((r) => [r.pack_id, r.status + (r.revoked_reason ? `/${r.revoked_reason}` : '')]));
  // The webhook's mapping (stripe-webhook-events.js): active/trialing -> active, past_due -> past_due, deleted or any other -> canceled.
  const ledgerStatus = (raw, deleted) => (deleted ? 'canceled' : raw === 'active' || raw === 'trialing' ? 'active' : raw === 'past_due' ? 'past_due' : 'canceled');
  async function deliver(sub, raw, at, { deleted = false, itemIds, sql = pg.sql, log = quiet } = {}) {
    const fresh = await ledger.recordLifecycle(pg.sql, { subscriptionId: sub, status: ledgerStatus(raw, deleted), at });
    if (!fresh) return 'stale';
    return (await syncPackAccess({ subscriptionId: sub, rawStatus: raw, deleted, itemIds, sql, log })) ? 'ok' : 'failed';
  }

  for (const lapse of ['unpaid', 'paused', 'incomplete']) {
    it(`${lapse} withdraws the packs and a later active restores exactly them (replayed events change nothing)`, async (t) => {
      if (skip(t)) return;
      const a = `lap-${lapse}`; const sub = `sub_${a}`;
      await grant(a, 'wordpress-agency', sub); await grant(a, 'ai-app-rescue', sub);
      assert.equal(await deliver(sub, lapse, 100), 'ok');
      assert.deepEqual(await state(a), { 'ai-app-rescue': 'revoked/lapsed', 'wordpress-agency': 'revoked/lapsed' });
      assert.deepEqual(await store.listActivePacks(pg.sql, a), []);
      assert.equal(await deliver(sub, lapse, 100), 'ok', 'a retry of the same lapse is applied again, harmlessly');
      assert.equal(await deliver(sub, 'active', 200), 'ok');
      assert.deepEqual(await state(a), { 'ai-app-rescue': 'active', 'wordpress-agency': 'active' });
      assert.equal(await deliver(sub, 'active', 200), 'ok'); assert.equal(await deliver(sub, 'trialing', 201), 'ok');
      assert.deepEqual(await state(a), { 'ai-app-rescue': 'active', 'wordpress-agency': 'active' });
    });
  }

  it('past_due changes nothing; a final cancel is permanent and a late active (newer timestamp) cannot bring the packs back', async (t) => {
    if (skip(t)) return;
    await grant('final-co', 'wordpress-agency', 'sub_final');
    assert.equal(await deliver('sub_final', 'past_due', 50), 'ok');
    assert.deepEqual(await state('final-co'), { 'wordpress-agency': 'active' });
    await deliver('sub_final', 'unpaid', 100);
    assert.equal(await deliver('sub_final', 'canceled', 150, { deleted: true }), 'ok');
    assert.deepEqual(await state('final-co'), { 'wordpress-agency': 'revoked' }, 'the lapsed reason is cleared by the final cancel');
    assert.equal(await deliver('sub_final', 'active', 120), 'stale', 'an older active is stale (ledger)');
    // even if a newer active arrives, nothing is restorable: the reason is gone
    await syncPackAccess({ subscriptionId: 'sub_final', rawStatus: 'active', sql: pg.sql, log: quiet });
    await pg.sql`UPDATE stripe_subscription_lifecycle SET status = 'active' WHERE stripe_subscription_id = 'sub_final'`;
    await syncPackAccess({ subscriptionId: 'sub_final', rawStatus: 'active', sql: pg.sql, log: quiet });
    assert.deepEqual(await state('final-co'), { 'wordpress-agency': 'revoked' });
  });

  it('canceled and incomplete_expired are final too (the same as deleted)', async (t) => {
    if (skip(t)) return;
    for (const raw of ['canceled', 'incomplete_expired']) {
      const sub = `sub_fin_${raw}`;
      await grant(`fin-${raw}`, 'wordpress-agency', sub);
      await deliver(sub, 'unpaid', 10);
      await deliver(sub, raw, 20);
      assert.deepEqual(await state(`fin-${raw}`), { 'wordpress-agency': 'revoked' }, raw);
    }
  });

  it('hand-revoked, refunded and NULL-reason rows never restore; a lapsed row beside them does (control)', async (t) => {
    if (skip(t)) return;
    const a = 'null-co'; const sub = 'sub_null';
    await grant(a, 'wordpress-agency', sub); await grant(a, 'ai-app-rescue', sub); await grant(a, 'wordpress-plugin-cert', sub);
    await pg.sql`UPDATE account_entitlements SET status = 'revoked', revoked_at = NOW() WHERE account_scope = ${a} AND pack_id = 'wordpress-agency'`; // hand or refund: no reason
    await pg.sql`UPDATE account_entitlements SET status = 'revoked', revoked_at = NOW(), revoked_reason = 'refund' WHERE account_scope = ${a} AND pack_id = 'ai-app-rescue'`;
    await deliver(sub, 'unpaid', 10);
    await deliver(sub, 'active', 20);
    assert.deepEqual(await state(a), { 'ai-app-rescue': 'revoked/refund', 'wordpress-agency': 'revoked', 'wordpress-plugin-cert': 'active' });
  });

  it('one-time packs (no subscription) and another subscription\'s rows are never touched', async (t) => {
    if (skip(t)) return;
    await grant('scope-co', 'wordpress-agency', 'sub_mine'); await grant('scope-co', 'tech-dd-license', null);
    await grant('other-co', 'wordpress-agency', 'sub_theirs');
    await deliver('sub_mine', 'unpaid', 10);
    assert.deepEqual(await state('scope-co'), { 'tech-dd-license': 'active', 'wordpress-agency': 'revoked/lapsed' });
    assert.deepEqual(await state('other-co'), { 'wordpress-agency': 'active' });
    await deliver('sub_mine', 'canceled', 20, { deleted: true });
    assert.equal((await state('scope-co'))['tech-dd-license'], 'active');
    assert.deepEqual(await state('other-co'), { 'wordpress-agency': 'active' });
  });

  it('an add-on item removed while lapsed stays off; one still on the subscription returns; a restore with no item list proves nothing (control)', async (t) => {
    if (skip(t)) return;
    const a = 'addon-lapse'; const sub = 'sub_addon_lapse';
    await grant(a, 'wordpress-agency', sub, 'cs_base');
    await grant(a, 'polyglot-appsec', sub, 'addon_si_kept'); await grant(a, 'compliance-posture', sub, 'addon_si_gone');
    await deliver(sub, 'unpaid', 10);
    await deliver(sub, 'active', 20, { itemIds: ['si_kept', 'si_base'] });
    assert.deepEqual(await state(a), { 'compliance-posture': 'revoked/lapsed', 'polyglot-appsec': 'active', 'wordpress-agency': 'active' });
    const none = 'addon-noitems';
    await grant(none, 'polyglot-appsec', 'sub_noitems', 'addon_si_x');
    await deliver('sub_noitems', 'unpaid', 10); await deliver('sub_noitems', 'active', 20);
    assert.deepEqual(await state(none), { 'polyglot-appsec': 'revoked/lapsed' }, 'no item list, no proof: not restored, still restorable later');
    await deliver('sub_noitems', 'active', 30, { itemIds: ['si_x'] });
    assert.deepEqual(await state(none), { 'polyglot-appsec': 'active' });
  });

  it('an unknown or missing status withdraws access but never destroys the row: a later active restores it', async (t) => {
    if (skip(t)) return;
    await grant('unk-co', 'wordpress-agency', 'sub_unk');
    assert.equal(await deliver('sub_unk', 'some_future_status', 10), 'ok');
    assert.deepEqual(await state('unk-co'), { 'wordpress-agency': 'revoked/lapsed' });
    await deliver('sub_unk', 'active', 20);
    assert.deepEqual(await state('unk-co'), { 'wordpress-agency': 'active' });
    assert.equal(await syncPackAccess({ subscriptionId: 'sub_unk', rawStatus: undefined, sql: pg.sql, log: quiet }), true);
    assert.equal(await syncPackAccess({ subscriptionId: '', rawStatus: 'unpaid', sql: pg.sql, log: quiet }), true, 'no subscription id: nothing to do');
  });

  it('a lapse and an active handled at the same time converge on the newest event, whichever statement lands first', async (t) => {
    if (skip(t)) return;
    for (let i = 0; i < 12; i += 1) {
      const a = `race-${i}`; const sub = `sub_race_${i}`;
      await grant(a, 'wordpress-agency', sub);
      await ledger.recordLifecycle(pg.sql, { subscriptionId: sub, status: 'canceled', at: 10 });
      await syncPackAccess({ subscriptionId: sub, rawStatus: 'unpaid', sql: pg.sql, log: quiet });
      // newest = active (t=30): the lapse (t=20) is in flight while the active is recorded and applied
      await ledger.recordLifecycle(pg.sql, { subscriptionId: sub, status: 'canceled', at: 20 });
      const lapse = syncPackAccess({ subscriptionId: sub, rawStatus: 'paused', sql: pg.sql, log: quiet });
      await ledger.recordLifecycle(pg.sql, { subscriptionId: sub, status: 'active', at: 30 });
      const restore = syncPackAccess({ subscriptionId: sub, rawStatus: 'active', sql: pg.sql, log: quiet });
      await Promise.all([lapse, restore]);
      // the newest event's handler is re-run once (a retry or the next event) and the state must be the newest's
      await syncPackAccess({ subscriptionId: sub, rawStatus: 'active', sql: pg.sql, log: quiet });
      assert.deepEqual(await state(a), { 'wordpress-agency': 'active' }, `run ${i}`);
    }
    // and the reverse: the newest is the lapse
    for (let i = 0; i < 12; i += 1) {
      const a = `race2-${i}`; const sub = `sub_race2_${i}`;
      await grant(a, 'wordpress-agency', sub);
      await ledger.recordLifecycle(pg.sql, { subscriptionId: sub, status: 'active', at: 20 });
      const restore = syncPackAccess({ subscriptionId: sub, rawStatus: 'active', sql: pg.sql, log: quiet });
      await ledger.recordLifecycle(pg.sql, { subscriptionId: sub, status: 'canceled', at: 30 });
      const lapse = syncPackAccess({ subscriptionId: sub, rawStatus: 'unpaid', sql: pg.sql, log: quiet });
      await Promise.all([restore, lapse]);
      await syncPackAccess({ subscriptionId: sub, rawStatus: 'unpaid', sql: pg.sql, log: quiet });
      assert.deepEqual(await state(a), { 'wordpress-agency': 'revoked/lapsed' }, `reverse run ${i}`);
    }
  });

  it('a database error returns false (the webhook answers 500) and the retry of the same event applies it: the ledger does not skip it', async (t) => {
    if (skip(t)) return;
    await grant('err-co', 'wordpress-agency', 'sub_error_identifier_9876');
    await deliver('sub_error_identifier_9876', 'unpaid', 10);
    const failing = new Proxy(pg.sql, { apply: (target, thisArg, args) => (String(args[0] && args[0][0]).includes('UPDATE account_entitlements') ? Promise.reject(new Error('db down')) : Reflect.apply(target, thisArg, args)) });
    const logged = [];
    assert.equal(await deliver('sub_error_identifier_9876', 'active', 20, { sql: failing, log: { error: (...x) => logged.push(x) } }), 'failed');
    assert.deepEqual(await state('err-co'), { 'wordpress-agency': 'revoked/lapsed' });
    assert.ok(logged.length === 1);
    assert.ok(!JSON.stringify(logged).includes('sub_error_identifier_9876'), 'the log carries no full subscription id');
    assert.equal(await deliver('sub_error_identifier_9876', 'active', 20), 'ok', 'Stripe\'s retry of the very same event is fresh (same timestamp, status not canceled) and restores');
    assert.deepEqual(await state('err-co'), { 'wordpress-agency': 'active' });
  });
});

describe('defaultStripeRequest error details (stand-in transport, no network, no key)', () => {
  const https = require('node:https');
  const portal = require('../website/app/lib/billing-portal');
  function answer(statusCode, body) {
    const orig = https.request; const sent = [];
    https.request = (opts, cb) => {
      const req = new EventEmitter(); req.setTimeout = () => {}; req.destroy = () => {}; req.end = () => {};
      req.write = (b) => sent.push(b);
      const res = new EventEmitter(); res.statusCode = statusCode;
      setImmediate(() => { cb(res); res.emit('data', Buffer.from(JSON.stringify(body))); res.emit('end'); });
      return req;
    };
    return { restore: () => { https.request = orig; }, sent };
  }
  const call = async (statusCode, body) => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_standin';
    const t = answer(statusCode, body);
    try { await portal.defaultStripeRequest('POST', '/v1/x', 'a=b', { idempotencyKey: 'k' }); return null; } catch (e) { return e; } finally { t.restore(); delete process.env.STRIPE_SECRET_KEY; }
  };

  it('a decline carries status, type and code with the message unchanged, and nothing secret', async () => {
    const e = await call(402, { error: { message: 'Your card was declined.', type: 'card_error', code: 'card_declined' } });
    assert.equal(e.message, 'Your card was declined.'); assert.equal(e.status, 402); assert.equal(e.type, 'card_error'); assert.equal(e.code, 'card_declined');
    assert.ok(!JSON.stringify(Object.entries(e)).includes('sk_test_standin'));
  });

  it('a 5xx that carries a Stripe message is an unknown outcome for the add-on key, a 402 is definite (the control pair)', async () => {
    const server = await call(500, { error: { message: 'An error occurred with our API.', type: 'api_error' } });
    const decline = await call(402, { error: { message: 'Your card was declined.', type: 'card_error', code: 'card_declined' } });
    assert.equal(server.status, 500); assert.equal(server.message, 'An error occurred with our API.');
    const { isDefiniteFailure } = require('../website/app/lib/pack-addon');
    assert.equal(isDefiniteFailure(server), false); assert.equal(isDefiniteFailure(decline), true);
    assert.equal(isDefiniteFailure(new Error('Stripe request timeout')), false);
  });
});
