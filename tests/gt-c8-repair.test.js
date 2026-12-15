'use strict';
/**
 * GT-C.8 audit repairs, real PostgreSQL (each test reports NOT CHECKED when no local Postgres can start):
 * the add-on Idempotency-Key after a decline (Stripe replays a saved answer, failures included, for 24 h),
 * the audit credit when the queue commits then throws, one-time pack ownership, and one open checkout per pack.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');
const { addPackToSubscription } = require('../website/app/lib/pack-addon');
const { redeemAuditCredit } = require('../website/app/lib/account-audit-redeem');
const credits = require('../website/app/lib/account-audit-credits-store');
const pc = require('../website/app/lib/pack-checkout');
const store = require('../website/app/lib/account-entitlements-store');

const real = require('../website/app/lib/product-catalog.ts');
const OPEN = new Set(['appsec-cloud', 'agency-wp', 'tech-dd-license', 'mergers-dataroom']);
const open = { ...real, ALL_SKUS: real.ALL_SKUS.map((x) => (OPEN.has(x.id) ? { ...x, sale: 'checkout' } : x)) };
const agency = open.ALL_SKUS.find((x) => x.id === 'appsec-cloud');
const quiet = { error() {} };

describe('GT-C.8 repairs (real PostgreSQL)', () => {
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

  // Stripe as documented: the first answer for an Idempotency-Key (success OR failure) is saved and replayed for 24 h.
  function stripe() {
    const st = { items: [], posts: [], saved: new Map(), mode: 'ok', status: 'active', hold: 0, nextId: 0 };
    const waiting = []; // hold = N: no POST is answered until N have arrived, so N requests really overlap
    const execute = async () => {
      const mode = st.mode;
      await new Promise((r) => setImmediate(r));
      if (mode === 'decline') return { fail: Object.assign(new Error('Your card was declined.'), { status: 402, type: 'card_error', code: 'card_declined' }) }; // what billing-portal.js defaultStripeRequest throws
      if (mode === 'decline402') return { fail: Object.assign(new Error('declined'), { status: 402 }) };
      if (mode === 'bare') return { fail: new Error('Your card was declined.') }; // no status: the outcome cannot be told
      if (mode === 'conflict') return { fail: Object.assign(new Error('key in use'), { status: 409 }) };
      if (mode === 'server') return { fail: Object.assign(new Error('An error occurred with our API.'), { status: 500, type: 'api_error' }) };
      const item = { id: `si_${++st.nextId}`, price: { id: 'price_test_1' } };
      st.items.push(item);
      if (mode === 'lost') return { fail: new Error('Stripe request timeout') };
      return { item };
    };
    st.request = async (method, p, body, opts = {}) => {
      if (p.startsWith('/v1/subscriptions/')) return { status: st.status };
      if (p.startsWith('/v1/prices')) return { data: [{ id: 'price_test_1', unit_amount: agency.priceCents, recurring: { interval: 'month' } }] };
      if (method === 'GET') return { data: st.items.slice() };
      const key = opts.idempotencyKey;
      st.posts.push(key);
      if (st.hold > 0) {
        st.hold -= 1;
        if (st.hold > 0) await new Promise((r) => waiting.push(r)); else waiting.splice(0).forEach((r) => r());
      }
      if (!st.saved.has(key)) st.saved.set(key, execute());
      const r = await st.saved.get(key);
      if (r.fail) { if (r.fail.status === 409) st.saved.delete(key); throw r.fail; } // a 409 is not saved: nothing executed
      return r.item;
    };
    return st;
  }
  const add = (st, account, extra = {}) => addPackToSubscription({ sku: 'appsec-cloud', account, customerEmail: `${account}@test.example`, sql: pg.sql, stripeRequest: st.request, catalog: open, env: {}, log: quiet, ...extra });
  const seed = (a, sub) => store.grantEntitlement(pg.sql, { accountScope: a, customerEmail: `${a}@test.example`, packId: 'wordpress-agency', sourceSku: 'agency-wp', stripeSessionId: `cs_${a}`, stripeSubscriptionId: sub });
  const grants = async (a) => (await pg.sql`SELECT COUNT(*)::int AS n FROM account_entitlements WHERE account_scope = ${a} AND source_sku = 'appsec-cloud'`)[0].n;
  const gen = async (a) => (await pg.sql`SELECT generation FROM account_addon_attempts WHERE account_scope = ${a}`)[0]?.generation ?? 0;

  for (const [label, mode] of [['a decline as the real transport reports it (status 402, card_error)', 'decline'], ['a 402 with a status only', 'decline402']]) {
    it(`after ${label} the retry uses a NEW key and bills once when the card works (Stripe replays the saved decline for the old key)`, async (t) => {
      if (skip(t)) return;
      const a = `dec-${mode}`;
      await seed(a, `sub_${a}`);
      const st = stripe(); st.mode = mode;
      const first = await add(st, a);
      assert.equal(first.status, 502); assert.equal(first.body.code, 'addon_failed');
      assert.equal(await grants(a), 0);
      assert.equal(await gen(a), 1, 'a definite failure moves the key generation');
      st.mode = 'ok';
      const retry = await add(st, a);
      assert.equal(retry.status, 200, JSON.stringify(retry.body));
      assert.equal(st.items.length, 1, 'billed once');
      assert.equal(new Set(st.posts).size, 2, 'the retry did not reuse the declined key');
      assert.ok(await grants(a) > 0);
      assert.equal(await gen(a), 1);
    });
  }

  it('concurrent duplicates that both see the decline move the generation once; the next try bills once', async (t) => {
    if (skip(t)) return;
    await seed('dup-dec', 'sub_dup_dec');
    const st = stripe(); st.mode = 'decline'; st.hold = 3;
    const rs = await Promise.all([add(st, 'dup-dec'), add(st, 'dup-dec'), add(st, 'dup-dec')]);
    assert.ok(rs.every((r) => r.status === 502));
    assert.equal(new Set(st.posts).size, 1, 'duplicates shared one key');
    assert.equal(await gen('dup-dec'), 1, 'one failed generation is one bump, not three');
    st.mode = 'ok';
    assert.equal((await add(st, 'dup-dec')).status, 200);
    assert.equal(st.items.length, 1);
  });

  it('a request that starts after the decline moved the key is a retry: its own key, its own bump, and still one bill', async (t) => {
    if (skip(t)) return;
    await seed('late-dec', 'sub_late_dec');
    const st = stripe(); st.mode = 'decline'; st.hold = 2;
    await Promise.all([add(st, 'late-dec'), add(st, 'late-dec')]);
    assert.equal(await gen('late-dec'), 1);
    assert.equal((await add(st, 'late-dec')).status, 502);
    assert.equal(new Set(st.posts).size, 2, 'the late request did not replay the first decline');
    assert.equal(await gen('late-dec'), 2, 'one bump per declined generation');
    st.mode = 'ok';
    const both = await Promise.all([add(st, 'late-dec'), add(st, 'late-dec')]);
    assert.ok(both.some((r) => r.status === 200), JSON.stringify(both));
    assert.equal(st.items.length, 1, 'billed once across every decline and retry');
  });

  for (const mode of ['lost', 'conflict', 'server', 'bare']) {
    it(`an unknown outcome (${mode}) keeps the key and never bills twice`, async (t) => {
      if (skip(t)) return;
      const a = `unk-${mode}`;
      await seed(a, `sub_${a}`);
      const st = stripe(); st.mode = mode;
      assert.equal((await add(st, a)).status, 502);
      assert.equal(await gen(a), 0, 'an unknown outcome does not move the key');
      st.mode = 'ok';
      const retry = await add(st, a);
      assert.equal(new Set(st.posts).size, 1, 'the retry reused the key (or found the item and made no POST)');
      if (mode === 'server' || mode === 'bare') { // Stripe caches a 500 under its key: stay on the key until the outcome is reconciled, never bill under a new one
        assert.equal(retry.status, 502); assert.equal(st.items.length, 0);
      } else {
        assert.equal(retry.status, 200, JSON.stringify(retry.body));
        assert.equal(st.items.length, 1, 'one item whether or not the first call reached Stripe');
      }
    });
  }

  it('a retry after the grant failed finds the live item: no second POST, no new key (control)', async (t) => {
    if (skip(t)) return;
    await seed('grant-fail', 'sub_grant_fail');
    const st = stripe();
    const failing = new Proxy(pg.sql, { apply: (target, thisArg, args) => (String(args[0] && args[0][0]).includes('INSERT INTO account_entitlements') ? Promise.reject(new Error('db down')) : Reflect.apply(target, thisArg, args)) });
    assert.equal((await add(st, 'grant-fail', { sql: failing })).status, 500);
    assert.equal((await add(st, 'grant-fail')).status, 200);
    assert.equal(st.posts.length, 1); assert.equal(st.items.length, 1); assert.equal(await gen('grant-fail'), 0);
  });

  it('KI 263 control pair: re-adding after revocation advances the idempotency epoch (even twice inside 24 h), while a same-state retry keeps the same key', async (t) => {
    if (skip(t)) return;
    await seed('rev-epoch', 'sub_rev_epoch');
    const st = stripe();
    const first = await add(st, 'rev-epoch');
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const key0 = st.posts[0];
    assert.equal(st.items.length, 1);

    // Revoke the fulfilled add-on in Postgres (real production state: rows are kept with status='revoked') and remove the item in Stripe.
    await pg.sql`UPDATE account_entitlements SET status = 'revoked', revoked_at = NOW() WHERE account_scope = 'rev-epoch' AND source_sku = 'appsec-cloud'`;
    st.items.length = 0;

    // Control: a transient 409 after revocation moves to epoch 1 on the first try, then a retry in the SAME state reuses the exact epoch-1 key.
    st.mode = 'conflict';
    assert.equal((await add(st, 'rev-epoch')).status, 502);
    const key1 = st.posts[1];
    assert.notEqual(key1, key0, 'revocation advances the idempotency epoch before hitting Stripe');
    st.mode = 'ok';
    const sameStateRetry = await add(st, 'rev-epoch');
    assert.equal(sameStateRetry.status, 200, JSON.stringify(sameStateRetry.body));
    assert.equal(st.posts.length, 3);
    assert.equal(st.posts[2], key1, 'control: same-state retry reuses the exact epoch-1 key');
    assert.equal(st.items.length, 1, 'billed once on the retry');

    // Second revocation inside the same 24 h window: epoch advances again -> fresh key on the very first POST, no stale replay.
    await pg.sql`UPDATE account_entitlements SET status = 'revoked', revoked_at = NOW() WHERE account_scope = 'rev-epoch' AND source_sku = 'appsec-cloud'`;
    st.items.length = 0;
    const postsBefore = st.posts.length;
    const third = await add(st, 'rev-epoch');
    assert.equal(third.status, 200, JSON.stringify(third.body));
    assert.equal(st.posts.length, postsBefore + 1, 'second re-add succeeded on the very first POST with its new epoch key');
    const key2 = st.posts[postsBefore];
    assert.notEqual(key2, key0);
    assert.notEqual(key2, key1);
    assert.equal(third.body.subscriptionItem, st.items[0].id);
    assert.ok((await store.listActivePacks(pg.sql, 'rev-epoch')).includes('polyglot-appsec'));
  });

  it('KI 263: a revoked add-on item still listed on Stripe is ignored and never resurrected as granted', async (t) => {
    if (skip(t)) return;
    await seed('rev-live-item', 'sub_rev_live');
    const st = stripe();
    const first = await add(st, 'rev-live-item');
    assert.equal(first.status, 200);
    const oldItemId = first.body.subscriptionItem;
    await pg.sql`UPDATE account_entitlements SET status = 'revoked', revoked_at = NOW() WHERE account_scope = 'rev-live-item' AND source_sku = 'appsec-cloud'`;
    // Leave oldItemId in st.items (simulating a stale Stripe list or lagged deletion): addPackToSubscription must NOT reuse oldItemId.
    const second = await add(st, 'rev-live-item');
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.notEqual(second.body.subscriptionItem, oldItemId, 'never grants on an already-revoked item id');
    assert.ok((await store.listActivePacks(pg.sql, 'rev-live-item')).includes('polyglot-appsec'));
  });

  // The queue: rows persist across calls like scan_queue's unique event_id.
  function queue() {
    const q = { seen: new Set(), scans: [], commitThenThrow: false, fail: false };
    q.enqueue = async (o) => {
      if (q.fail) throw new Error('queue down');
      if (q.seen.has(o.eventId)) return { duplicate: true, id: null };
      q.seen.add(o.eventId); q.scans.push(o.eventId);
      await pg.sql`INSERT INTO scan_queue (event_id, repository, sha, status) VALUES (${o.eventId}, 'a/b', 'sha', 'queued')`;
      if (q.commitThenThrow) throw new Error('connection lost after commit');
      return { duplicate: false, id: q.scans.length };
    };
    return q;
  }
  const redeem = (q, a, extra = {}) => redeemAuditCredit({ sku: 'quick', target: 'https://github.com/acme/app', account: a, sql: pg.sql, enqueue: q.enqueue, log: quiet, ...extra });
  const unspent = async (a) => (await pg.sql`SELECT COUNT(*)::int AS n FROM account_audit_credits WHERE account_scope = ${a} AND spent_at IS NULL`)[0].n;
  const grantTwo = async (a) => { for (const s of ['x1', 'x2']) await credits.grantCredit(pg.sql, { accountScope: a, sku: 'quick', stripeSessionId: `${a}-${s}` }); };

  it('the queue commits then throws: the credit stays spent and the answer is not "queued" nor "kept"; the next credit still works', async (t) => {
    if (skip(t)) return;
    await grantTwo('stuck-co');
    const q = queue(); q.commitThenThrow = true;
    const first = await redeem(q, 'stuck-co');
    assert.equal(first.status, 409); assert.equal(first.body.code, 'audit_already_queued'); assert.equal(first.body.queued, undefined);
    assert.equal(await unspent('stuck-co'), 1, 'the scan exists, so that credit is spent');
    q.commitThenThrow = false;
    const second = await redeem(q, 'stuck-co');
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(q.scans.length, 2, 'one scan per credit');
    assert.equal(await unspent('stuck-co'), 0);
  });

  it('two credits, the first stuck by a refund that raced the commit: duplicate keeps it spent and the second credit is not blocked', async (t) => {
    if (skip(t)) return;
    await grantTwo('two-co');
    const q = queue();
    assert.equal((await redeem(q, 'two-co')).status, 200);
    // The earlier attempt committed but its credit was refunded (the crash window this repair closes, replayed here directly).
    await pg.sql`UPDATE account_audit_credits SET spent_at = NULL, spent_queue_event_id = NULL WHERE account_scope = 'two-co' AND id = (SELECT MIN(id) FROM account_audit_credits WHERE account_scope = 'two-co')`;
    const dup = await redeem(q, 'two-co');
    assert.equal(dup.status, 409); assert.equal(dup.body.code, 'audit_already_queued');
    assert.equal(await unspent('two-co'), 1, 'the stuck credit is spent for good; the other is untouched');
    assert.equal((await redeem(q, 'two-co')).status, 200, 'the second credit is not blocked by the first');
    assert.equal((await redeem(q, 'two-co')).body.code, 'audit_no_credit');
    assert.equal(q.scans.length, 2);
  });

  it('a true enqueue failure (nothing committed) still gives the credit back (control)', async (t) => {
    if (skip(t)) return;
    await grantTwo('fail-co');
    const q = queue(); q.fail = true;
    const r = await redeem(q, 'fail-co');
    assert.equal(r.status, 502); assert.equal(r.body.code, 'audit_queue_failed');
    assert.equal(await unspent('fail-co'), 2);
    q.fail = false;
    assert.equal((await redeem(q, 'fail-co')).status, 200);
  });

  it('a one-time pack the account owns and has active is refused in both the cart and single-sku shapes; audits and unowned packs are not (control)', async () => {
    const owned = async () => [{ pack_id: 'tech-dd-license' }];
    for (const skuIds of [['tech-dd-license'], ['tech-dd-license', 'quick']]) {
      const r = await pc.ownedRecurringRefusal({ skuIds, scope: 'acme', sql: owned, catalog: open });
      assert.equal(r.status, 409, skuIds.join()); assert.equal(r.body.code, 'pack_already_owned');
    }
    assert.equal(await pc.ownedRecurringRefusal({ skuIds: ['quick'], scope: 'acme', sql: owned, catalog: open }), null);
    assert.equal(await pc.ownedRecurringRefusal({ skuIds: ['mergers-dataroom'], scope: 'acme', sql: owned, catalog: open }), null);
  });

  it('two tabs: exactly one of two concurrent pack checkouts gets a session claim; a refused one holds nothing; release and expiry reopen it', async (t) => {
    if (skip(t)) return;
    const claim = (skuIds, scope = 'tabs-co') => pc.claimPackCheckout({ skuIds, scope, sql: pg.sql, catalog: open });
    const [a, b] = await Promise.all([claim(['agency-wp']), claim(['agency-wp'])]);
    assert.equal([a, b].filter((c) => !c.refusal).length, 1, 'one winner');
    const loser = a.refusal ? a : b; const winner = a.refusal ? b : a;
    assert.equal(loser.refusal.status, 409); assert.equal(loser.refusal.body.code, 'checkout_in_progress');
    assert.ok(winner.expiresAt > Date.now() / 1000 + 1800, 'the session lives at least Stripe\'s 30 minutes');
    assert.ok((await claim(['agency-wp'])).refusal, 'still held');
    assert.equal((await claim(['agency-wp'], 'other-co')).refusal, undefined, 'another account is unaffected');
    await winner.release();
    const again = await claim(['agency-wp']);
    assert.equal(again.refusal, undefined, 'released');
    await pg.sql`UPDATE account_checkout_claims SET expires_at = NOW() - INTERVAL '1 second' WHERE account_scope = 'tabs-co'`;
    assert.equal((await claim(['agency-wp'])).refusal, undefined, 'an expired claim is taken over');
  });

  it('overlapping carts: a refused cart gives back the packs it had already taken; an audit-only cart claims nothing', async (t) => {
    if (skip(t)) return;
    const claim = (skuIds) => pc.claimPackCheckout({ skuIds, scope: 'overlap-co', sql: pg.sql, catalog: open });
    assert.equal((await claim(['tech-dd-license'])).refusal, undefined);
    assert.ok((await claim(['mergers-dataroom', 'tech-dd-license'])).refusal, 'overlaps the held pack');
    assert.equal((await claim(['mergers-dataroom'])).refusal, undefined, 'the pack the refused cart took first was released');
    const audit = await claim(['quick']);
    assert.equal(audit.refusal, undefined); assert.equal(audit.expiresAt, undefined);
  });
});
