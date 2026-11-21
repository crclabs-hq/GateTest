'use strict';

// =============================================================================
// Stripe webhook hardening, the REAL route on a REAL local PostgreSQL:
// replay window, per-event idempotency, the e-mailed key is the stored key,
// a late completion cannot re-activate a cancelled subscription, unknown
// event types are acknowledged and logged. Every rule has its control: the
// fresh, first-time, in-order event that must still be processed.
// =============================================================================

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');

const SECRET = 'whsec_hardening_fixture';
const sent = [];
let mailOk = true;
let pg;
let webhook;
let warnings;
let realWarn;
// One-shot hook run right after the first statement whose text matches `match` returns, so a
// test can put another delivery exactly between two of the route's own statements.
let hook = null;
let failMarks = 0; // the next N key_emailed_at writes throw (the mark-after-send window)
function hookedSql(strings, ...values) {
  if (failMarks > 0 && /SET key_emailed_at = NOW/.test(strings.join('?'))) { failMarks--; return Promise.reject(new Error('db blip')); }
  const run = pg.sql(strings, ...values);
  const h = hook;
  if (!h || !h.match.test(strings.join('?'))) return run;
  hook = null;
  return run.then(async (rows) => { await h.then(); return rows; });
}

// The real migration directory, as deploy applies it: the runner refuses a numbering gap, so this
// also proves 0004 follows 0003 with no hole.
const SCHEMA_DIR = path.join(__dirname, '..', 'website', 'migrations', 'schema');

before(async () => {
  pg = startLocalPg();
  if (!pg.available) return;
  const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
  assert.equal((await runMigrations(adapter, SCHEMA_DIR)).status, 'applied');
  gate.useAdapterForTests(adapter);
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  const NextResponse = { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) };
  webhook = loadTsRoute('app/api/stripe-webhook/route.ts', {
    'next/server': { NextResponse, after: () => {} },
    '../../lib/scan-executor': { runScanJob: async () => { throw new Error('a scan must not run for a subscription'); } },
    '../../lib/server-spend-guard': { withPaidRun: async (_p, fn) => fn() },
    '../../lib/db': { getDb: () => hookedSql },
    '@/app/lib/db': { getDb: () => hookedSql },
    '@/app/lib/digest-mailer': {
      sendApiKeyEmail: async (m) => {
        if (!mailOk) return { ok: false, error: 'provider down' };
        sent.push(m);
        return { ok: true };
      },
    },
  });
  realWarn = console.warn;
});
after(() => {
  gate.useAdapterForTests(null);
  delete process.env.STRIPE_WEBHOOK_SECRET;
  if (realWarn) console.warn = realWarn;
  if (pg && pg.available) pg.stop();
});
beforeEach(() => {
  hook = null;
  failMarks = 0;
  sent.length = 0;
  mailOk = true;
  warnings = [];
  if (realWarn) console.warn = (...a) => { warnings.push(a); };
});
const skipNoPg = (t) => {
  if (pg && pg.available) return false;
  t.skip(`NOT CHECKED: ${pg && pg.reason}`);
  return true;
};

function request(event, { t = Math.floor(Date.now() / 1000), secrets = [SECRET], payload } = {}) {
  const text = payload !== undefined ? payload : JSON.stringify(event);
  const sigs = secrets.map((s) => `v1=${crypto.createHmac('sha256', s).update(`${t}.${JSON.stringify(event)}`).digest('hex')}`);
  return { text: async () => text, headers: new Headers({ 'stripe-signature': `t=${t},${sigs.join(',')}` }) };
}
let seq = 0;
const nextId = () => `evt_hardening_${process.pid}_${++seq}`;
const mcpCompleted = (sub, over = {}) => ({
  id: nextId(), type: 'checkout.session.completed', created: Math.floor(Date.now() / 1000),
  data: { object: {
    id: `cs_${sub}`, mode: 'subscription', subscription: sub, customer: 'cus_h',
    customer_details: { email: 'dev@acme.example' }, metadata: { tier: 'mcp' }, ...over,
  } },
});
const continuousCompleted = (sub) => ({
  id: nextId(), type: 'checkout.session.completed', created: Math.floor(Date.now() / 1000),
  data: { object: {
    id: `cs_${sub}`, mode: 'subscription', subscription: sub, customer: 'cus_c',
    customer_details: { email: 'dev@acme.example' }, metadata: { tier: 'continuous', repo_url: `https://github.com/acme/${sub}` },
  } },
});
const continuousRow = async (sub) => (await pg.sql`SELECT status FROM continuous_subscriptions WHERE stripe_subscription_id = ${sub}`)[0];
const lifecycle = (type, sub, status, created) => ({ id: nextId(), type, created, data: { object: { id: sub, status } } });
const { hashCredential } = require('../website/app/lib/credential-hash');
const storedKey = async (sub) => (await pg.sql`SELECT api_key, api_key_hash, api_key_prefix, key_emailed_at, status FROM mcp_subscriptions WHERE stripe_subscription_id = ${sub}`)[0];

describe('replay window (real route)', () => {
  it('a fresh signed event is accepted; a stale, a future and a tampered one are 401 and run nothing', async (t) => {
    if (skipNoPg(t)) return;
    const ok = await webhook.POST(request(mcpCompleted('sub_win_ok')));
    assert.equal(ok.status, 200);
    assert.equal(sent.length, 1, 'control: the fresh event ran');
    const now = Math.floor(Date.now() / 1000);
    for (const t0 of [now - 400, now + 400]) {
      const res = await webhook.POST(request(mcpCompleted('sub_win_bad'), { t: t0 }));
      assert.equal(res.status, 401);
    }
    const ev = mcpCompleted('sub_win_bad');
    const tampered = await webhook.POST(request(ev, { payload: JSON.stringify(ev) + ' ' }));
    assert.equal(tampered.status, 401);
    assert.equal(sent.length, 1);
    assert.equal(await storedKey('sub_win_bad'), undefined);
  });

  it('a header carrying signatures for two secrets is accepted on the configured one', async (t) => {
    if (skipNoPg(t)) return;
    const res = await webhook.POST(request(mcpCompleted('sub_rot'), { secrets: ['whsec_previous', SECRET] }));
    assert.equal(res.status, 200);
    assert.equal(sent.length, 1);
  });
});

describe('idempotent events and the e-mailed key (real route)', () => {
  it('the same event delivered twice: one row, one e-mail, the e-mailed key is the stored key', async (t) => {
    if (skipNoPg(t)) return;
    const ev = mcpCompleted('sub_dup');
    assert.equal((await webhook.POST(request(ev))).status, 200);
    const again = await webhook.POST(request(ev));
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(sent.length, 1, 'no second e-mail');
    const row = await storedKey('sub_dup');
    assert.equal(hashCredential(sent[0].apiKey), row.api_key_hash, 'the e-mailed key hashes to the stored hash');
    assert.equal(row.api_key, null, 'the raw key is not stored');
    assert.equal(sent[0].apiKey.startsWith(row.api_key_prefix), true);
    assert.ok(row.key_emailed_at, 'delivery is recorded');
    assert.equal((await pg.sql`SELECT count(*)::int AS n FROM mcp_subscriptions WHERE stripe_subscription_id = ${'sub_dup'}`)[0].n, 1);
  });

  it('the key was mailed but the first delivery marks fail: the mark is retried (3 tries), so a replay does not rotate the key', async (t) => {
    if (skipNoPg(t)) return;
    failMarks = 2;
    const ev = mcpCompleted('sub_mark_retry');
    assert.equal((await webhook.POST(request(ev))).status, 200);
    assert.equal(failMarks, 0, 'both injected failures were hit');
    assert.ok((await storedKey('sub_mark_retry')).key_emailed_at, 'the third try recorded delivery');
    await webhook.POST(request(mcpCompleted('sub_mark_retry')));
    assert.equal(sent.length, 1, 'no second e-mail, no rotation');
    assert.equal(hashCredential(sent[0].apiKey), (await storedKey('sub_mark_retry')).api_key_hash);
  });

  it('e-mail fails -> 500; the retry replaces the undelivered key and sends the one now stored (never a dead one), then the event is done', async (t) => {
    if (skipNoPg(t)) return;
    const ev = mcpCompleted('sub_retry');
    mailOk = false;
    assert.equal((await webhook.POST(request(ev))).status, 500);
    const first = await storedKey('sub_retry');
    mailOk = true;
    const retry = await webhook.POST(request(ev));
    assert.equal(retry.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(first.key_emailed_at, null, 'control: attempt 1 delivered nothing');
    const second = await storedKey('sub_retry');
    assert.equal(hashCredential(sent[0].apiKey), second.api_key_hash, 'the key delivered on attempt 2 is the key stored now');
    assert.ok(second.key_emailed_at);
    assert.equal(second.api_key, null);
    const [led] = await pg.sql`SELECT status, attempts FROM stripe_events WHERE event_id = ${ev.id}`;
    assert.equal(led.status, 'done');
    assert.equal(led.attempts, 2);
  });

  it('an event another delivery is still processing is 409 (Stripe retries), and runs nothing', async (t) => {
    if (skipNoPg(t)) return;
    const ev = mcpCompleted('sub_busy');
    await pg.sql`INSERT INTO stripe_events (event_id, event_type) VALUES (${ev.id}, ${ev.type})`;
    const res = await webhook.POST(request(ev));
    assert.equal(res.status, 409);
    assert.equal(sent.length, 0);
  });

  it('a different event id for the same subscription never rotates the delivered key', async (t) => {
    if (skipNoPg(t)) return;
    await webhook.POST(request(mcpCompleted('sub_two')));
    const hash = (await storedKey('sub_two')).api_key_hash;
    const again = await webhook.POST(request(mcpCompleted('sub_two')));
    assert.equal(again.body.note, 'already_delivered');
    assert.equal((await storedKey('sub_two')).api_key_hash, hash, 'a delivered key is never replaced by a replay');
    assert.equal(sent.length, 1, 'and it cannot be re-sent: only its hash is held');
    assert.equal(hashCredential(sent[0].apiKey), hash);
  });
});

describe('a completion cannot move a subscription backwards (real route)', () => {
  it('cancelled, then a late checkout.session.completed: stays cancelled, no key mailed', async (t) => {
    if (skipNoPg(t)) return;
    const now = Math.floor(Date.now() / 1000);
    const done = mcpCompleted('sub_late', { }); done.created = now - 100;
    assert.equal((await webhook.POST(request(done))).status, 200);
    assert.equal(sent.length, 1);
    await webhook.POST(request(lifecycle('customer.subscription.deleted', 'sub_late', 'canceled', now - 50)));
    assert.equal((await storedKey('sub_late')).status, 'canceled');
    const late = mcpCompleted('sub_late'); late.created = now - 100;
    const res = await webhook.POST(request(late));
    assert.equal(res.status, 200);
    assert.equal(res.body.note, 'superseded_by_cancellation');
    assert.equal((await storedKey('sub_late')).status, 'canceled');
    assert.equal(sent.length, 1, 'no new e-mail');
  });

  it('even a replay that reaches the store keeps the cancelled status (store-level guard)', async (t) => {
    if (skipNoPg(t)) return;
    const store = require('../website/app/lib/mcp-subscription-store');
    await webhook.POST(request(mcpCompleted('sub_store')));
    await store.setMcpSubscriptionStatus(pg.sql, 'sub_store', 'canceled');
    const row = await store.upsertMcpSubscription(pg.sql, { stripeSubscriptionId: 'sub_store', apiKey: store.generateApiKey(), status: 'active' });
    assert.equal(row.status, 'canceled');
  });

  it('control: a completion that predates no cancellation activates; a stale lifecycle event is ignored', async (t) => {
    if (skipNoPg(t)) return;
    const now = Math.floor(Date.now() / 1000);
    assert.equal((await webhook.POST(request(mcpCompleted('sub_order')))).status, 200);
    assert.equal((await storedKey('sub_order')).status, 'active');
    await webhook.POST(request(lifecycle('customer.subscription.deleted', 'sub_order', 'canceled', now)));
    const stale = await webhook.POST(request(lifecycle('customer.subscription.updated', 'sub_order', 'active', now - 30)));
    assert.equal(stale.body.note, 'stale_lifecycle_event');
    assert.equal((await storedKey('sub_order')).status, 'canceled', 'an older updated does not undo the deleted');
    const newer = await webhook.POST(request(lifecycle('customer.subscription.updated', 'sub_order', 'active', now + 30)));
    assert.equal(newer.body.note, undefined, 'control: a newer event is applied');
    assert.equal((await storedKey('sub_order')).status, 'active');
  });
});

describe('a cancel that lands between the completion\'s read and its write (real route, both tiers)', () => {
  const tiers = [
    { name: 'MCP', completed: mcpCompleted, row: storedKey, store: 'mcp_subscriptions' },
    { name: 'Continuous', completed: continuousCompleted, row: continuousRow, store: 'continuous_subscriptions' },
  ];
  for (const tier of tiers) {
    it(`${tier.name}: customer.subscription.deleted processed after the lifecycle read leaves the row cancelled, no key mailed`, async (t) => {
      if (skipNoPg(t)) return;
      const sub = `sub_race_read_${tier.name.toLowerCase()}`;
      const done = tier.completed(sub);
      hook = {
        match: /FROM stripe_subscription_lifecycle/,
        then: async () => {
          const del = await webhook.POST(request(lifecycle('customer.subscription.deleted', sub, 'canceled', done.created)));
          assert.equal(del.status, 200);
        },
      };
      const res = await webhook.POST(request(done));
      assert.equal(hook, null, 'the cancel ran between the read and the write');
      assert.equal(res.status, 200);
      assert.equal(res.body.note, 'superseded_by_cancellation');
      assert.equal((await tier.row(sub)).status, 'canceled');
      assert.equal(sent.length, 0, 'no key mailed for a cancelled subscription');
    });

    it(`${tier.name}: a cancel recorded while the write runs (its store update missed the new row) still ends cancelled`, async (t) => {
      if (skipNoPg(t)) return;
      const sub = `sub_race_write_${tier.name.toLowerCase()}`;
      const done = tier.completed(sub);
      const ledgerLib = require('../website/app/lib/stripe-event-ledger');
      hook = {
        match: new RegExp(`INSERT INTO ${tier.store}`),
        then: async () => {
          assert.equal(await ledgerLib.recordLifecycle(pg.sql, { subscriptionId: sub, status: 'canceled', at: done.created }), true);
        },
      };
      const res = await webhook.POST(request(done));
      assert.equal(hook, null, 'the cancel was recorded during the write');
      assert.equal(res.status, 200);
      assert.equal(res.body.note, 'superseded_by_cancellation');
      assert.equal((await tier.row(sub)).status, 'canceled');
      assert.equal(sent.length, 0);
    });

    it(`${tier.name} control: with no cancel the completion activates`, async (t) => {
      if (skipNoPg(t)) return;
      const sub = `sub_race_ctl_${tier.name.toLowerCase()}`;
      const res = await webhook.POST(request(tier.completed(sub)));
      assert.equal(res.status, 200);
      assert.equal(res.body.note, undefined);
      assert.equal((await tier.row(sub)).status, 'active');
    });
  }

  it('Continuous store-level guard: an upsert never re-activates a cancelled row', async (t) => {
    if (skipNoPg(t)) return;
    const store = require('../website/app/lib/continuous-subscription-store');
    const base = { stripeSubscriptionId: 'sub_cstore', repoUrl: 'https://github.com/acme/cstore' };
    assert.equal((await store.upsertSubscription(pg.sql, { ...base, status: 'active' })).status, 'active');
    await store.setSubscriptionStatus(pg.sql, 'sub_cstore', 'canceled');
    const row = await store.upsertSubscription(pg.sql, { ...base, status: 'active' });
    assert.equal(row.status, 'canceled');
    assert.equal((await continuousRow('sub_cstore')).status, 'canceled');
  });

  it('control: a Continuous upsert still moves past_due back to active', async (t) => {
    if (skipNoPg(t)) return;
    const store = require('../website/app/lib/continuous-subscription-store');
    const base = { stripeSubscriptionId: 'sub_cdue', repoUrl: 'https://github.com/acme/cdue' };
    await store.upsertSubscription(pg.sql, { ...base, status: 'past_due' });
    assert.equal((await store.upsertSubscription(pg.sql, { ...base, status: 'active' })).status, 'active');
  });

  it('store-level guard on insert: a recorded cancellation at or after the completion is stored cancelled (both stores)', async (t) => {
    if (skipNoPg(t)) return;
    const ledgerLib = require('../website/app/lib/stripe-event-ledger');
    const cstore = require('../website/app/lib/continuous-subscription-store');
    const mstore = require('../website/app/lib/mcp-subscription-store');
    const at = Math.floor(Date.now() / 1000);
    await ledgerLib.recordLifecycle(pg.sql, { subscriptionId: 'sub_ins_c', status: 'canceled', at });
    await ledgerLib.recordLifecycle(pg.sql, { subscriptionId: 'sub_ins_m', status: 'canceled', at });
    const c = await cstore.upsertSubscription(pg.sql, { stripeSubscriptionId: 'sub_ins_c', repoUrl: 'https://github.com/acme/ins', status: 'active', notCancelledSince: at });
    const m = await mstore.upsertMcpSubscription(pg.sql, { stripeSubscriptionId: 'sub_ins_m', apiKey: mstore.generateApiKey(), status: 'active', notCancelledSince: at });
    assert.equal(c.status, 'canceled');
    assert.equal(m.status, 'canceled');
    // control: a cancellation older than the completion does not block it
    await ledgerLib.recordLifecycle(pg.sql, { subscriptionId: 'sub_ins_old', status: 'canceled', at: at - 60 });
    const fresh = await cstore.upsertSubscription(pg.sql, { stripeSubscriptionId: 'sub_ins_old', repoUrl: 'https://github.com/acme/old', status: 'active', notCancelledSince: at });
    assert.equal(fresh.status, 'active');
  });
});

describe('unknown event types (real route)', () => {
  it('acknowledged 200, handled:false, logged by type; money events included', async (t) => {
    if (skipNoPg(t)) return;
    for (const type of ['charge.refunded', 'invoice.payment_failed', 'something.new']) {
      warnings.length = 0;
      const res = await webhook.POST(request({ id: nextId(), type, created: Math.floor(Date.now() / 1000), data: { object: {} } }));
      assert.equal(res.status, 200);
      assert.equal(res.body.handled, false);
      assert.ok(warnings.some((w) => w[1] && w[1].type === type), `${type} was logged`);
    }
  });
});

describe('the ledger being unreadable is not-checked, never a silent pass (real route)', () => {
  it('schema behind 0004 -> 503 not_checked and nothing ran', async (t) => {
    if (skipNoPg(t)) return;
    gate.useAdapterForTests({ async query() { return [{ version: 1 }]; }, async transaction() { throw new Error('no ddl'); } });
    try {
      const res = await webhook.POST(request(mcpCompleted('sub_nodb')));
      assert.equal(res.status, 503);
      assert.equal(res.body.state, 'not_checked');
      assert.equal(sent.length, 0);
    } finally {
      gate.useAdapterForTests(fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' }));
    }
  });
});
