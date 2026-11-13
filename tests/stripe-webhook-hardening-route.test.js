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
const fs = require('node:fs');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const { makeTempDir } = require('./helpers/tmp-dir');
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

// The runner refuses a gap in the numbering, and while the sibling branches that own 0002 and 0003
// are unmerged 0004 sits after a hole: a missing number is filled with a no-op. The SQL under test is unchanged.
function renumberedSchemaDir() {
  const src = path.join(__dirname, '..', 'website', 'migrations', 'schema');
  const dir = makeTempDir('gt-stripe-hardening-');
  const files = fs.readdirSync(src).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
  const last = Number(files[files.length - 1].slice(0, 4));
  for (let v = 1; v <= last; v++) {
    const pad = String(v).padStart(4, '0');
    const real = files.find((f) => f.startsWith(pad));
    if (real) fs.copyFileSync(path.join(src, real), path.join(dir, real));
    else fs.writeFileSync(path.join(dir, `${pad}_placeholder.sql`), '--#\nSELECT 1\n');
  }
  return dir;
}

before(async () => {
  pg = startLocalPg();
  if (!pg.available) return;
  const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
  assert.equal((await runMigrations(adapter, renumberedSchemaDir())).status, 'applied');
  gate.useAdapterForTests(adapter);
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  const NextResponse = { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) };
  webhook = loadTsRoute('app/api/stripe-webhook/route.ts', {
    'next/server': { NextResponse, after: () => {} },
    '../../lib/scan-executor': { runScanJob: async () => { throw new Error('a scan must not run for a subscription'); } },
    '../../lib/server-spend-guard': { withPaidRun: async (_p, fn) => fn() },
    '../../lib/db': { getDb: () => pg.sql },
    '@/app/lib/db': { getDb: () => pg.sql },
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
const lifecycle = (type, sub, status, created) => ({ id: nextId(), type, created, data: { object: { id: sub, status } } });
const storedKey = async (sub) => (await pg.sql`SELECT api_key, status FROM mcp_subscriptions WHERE stripe_subscription_id = ${sub}`)[0];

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
    assert.equal(sent[0].apiKey, row.api_key);
    assert.equal((await pg.sql`SELECT count(*)::int AS n FROM mcp_subscriptions WHERE stripe_subscription_id = ${'sub_dup'}`)[0].n, 1);
  });

  it('e-mail fails -> 500; the retry re-sends the SAME stored key (never a dead one), then the event is done', async (t) => {
    if (skipNoPg(t)) return;
    const ev = mcpCompleted('sub_retry');
    mailOk = false;
    assert.equal((await webhook.POST(request(ev))).status, 500);
    const first = await storedKey('sub_retry');
    mailOk = true;
    const retry = await webhook.POST(request(ev));
    assert.equal(retry.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].apiKey, first.api_key, 'the key stored on attempt 1 is the key delivered on attempt 2');
    assert.equal((await storedKey('sub_retry')).api_key, first.api_key, 'not rotated');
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
    const key = (await storedKey('sub_two')).api_key;
    await webhook.POST(request(mcpCompleted('sub_two')));
    assert.equal((await storedKey('sub_two')).api_key, key);
    assert.ok(sent.every((m) => m.apiKey === key), 'every e-mail carries the stored key');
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
