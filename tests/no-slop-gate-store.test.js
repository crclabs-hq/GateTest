'use strict';

// =============================================================================
// website/app/lib/no-slop-gate-store.js against a REAL local PostgreSQL
// (ADR-011, PR B). Control pairs (Doctrine #3): every refusal has the accepted
// case beside it, and the revoked-key cases sit beside an active key that must
// keep working. Without server binaries the suite says it was NOT run.
// =============================================================================

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startLocalPg } = require('./helpers/pg-local');
const store = require('../website/app/lib/no-slop-gate-store');
const product = require('../website/app/lib/no-slop-gate-product');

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
let sql;
before(async () => {
  pg = startLocalPg();
  if (pg.available) { sql = pg.sql; await migrate(pg); }
});
after(() => { gate.useAdapterForTests(null); if (pg && pg.available) pg.stop(); });

const skipNoPg = (t) => {
  if (pg && pg.available) return false;
  t.skip(`NOT CHECKED: ${pg && pg.reason}`);
  return true;
};

describe('key shape and hashing (no database needed)', () => {
  it('a key is gtns_ + 64 hex = 69 characters (the same random part as gtmcp_)', () => {
    const k = store.generateApiKey();
    assert.equal(k.length, product.NO_SLOP_KEY_LENGTH);
    assert.match(k, /^gtns_[0-9a-f]{64}$/);
    assert.notEqual(store.generateApiKey(), k);
  });

  it('the stored form never equals the key and holds no part of it beyond prefix and last four', () => {
    const k = store.generateApiKey();
    const h = store.hashApiKey(k);
    assert.match(h, /^[0-9a-f]{64}$/);
    assert.notEqual(h, k);
    assert.ok(!h.includes(k.slice(5, 25)));
    const shown = store.keyDisplay(k);
    assert.equal(shown.prefix, k.slice(0, 9));
    assert.equal(shown.last4, k.slice(-4));
  });

  it('isNoSlopKey accepts a real key and refuses an MCP key, a short key and non-strings', () => {
    assert.equal(store.isNoSlopKey(store.generateApiKey()), true);
    assert.equal(store.isNoSlopKey(`gtmcp_${'a'.repeat(64)}`), false);
    assert.equal(store.isNoSlopKey('gtns_abc'), false);
    assert.equal(store.isNoSlopKey(undefined), false);
  });

  it('owner scope: a repo URL, host/owner and a bare owner agree; a foreign host or bad owner is null', () => {
    assert.equal(store.normalizeOwnerScope('https://GitHub.com/Acme/widgets.git'), 'github.com/acme');
    assert.equal(store.normalizeOwnerScope('github.com/acme'), 'github.com/acme');
    assert.equal(store.normalizeOwnerScope('Acme'), 'github.com/acme');
    assert.equal(store.normalizeOwnerScope('https://gluecron.com/acme/x'), 'gluecron.com/acme');
    assert.equal(store.normalizeOwnerScope('https://evil.example/acme/x'), null);
    assert.equal(store.normalizeOwnerScope('acme; drop table'), null);
    assert.equal(store.normalizeOwnerScope(''), null);
  });
});

describe('issue, verify, revoke (real PostgreSQL)', () => {
  const base = { stripeCustomerId: 'cus_1', ownerScope: 'https://github.com/acme/widgets', email: 'dev@acme.example' };

  it('issues a key; only its hash is in the database; the key verifies', async (t) => {
    if (skipNoPg(t)) return;
    const apiKey = store.generateApiKey();
    const row = await store.upsertSubscription(sql, { ...base, stripeSubscriptionId: 'sub_issue', apiKey });
    assert.equal(row.ownerScope, 'github.com/acme');
    assert.equal(row.keyIsCurrent, true);
    assert.equal(row.keyEmailedAt, null);
    const raw = await sql`SELECT * FROM no_slop_gate_subscriptions WHERE stripe_subscription_id = ${'sub_issue'}`;
    const stored = JSON.stringify(raw[0]);
    assert.ok(!stored.includes(apiKey), 'the key itself is not stored anywhere in the row');
    assert.equal(raw[0].api_key_hash, store.hashApiKey(apiKey));
    assert.equal(raw[0].key_prefix, apiKey.slice(0, 9));
    // pg-local.js coerces any all-digit field to a Number (its CSV parser has no raw
    // mode), so a key whose last four hex characters are digits reads back as 5850,
    // not '5850'. Compare as text; the column itself is TEXT.
    assert.equal(String(raw[0].key_last4), apiKey.slice(-4));
    const found = await store.findActiveByKey(sql, apiKey);
    assert.deepEqual([found.ownerScope, found.status], ['github.com/acme', 'active']);
    // control: an unknown key of the right shape is not found
    assert.equal(await store.findActiveByKey(sql, store.generateApiKey()), null);
  });

  it('a key ending in four digits is stored and shown as text (the case that made this test flaky)', async (t) => {
    if (skipNoPg(t)) return;
    const apiKey = `gtns_${'ab'.repeat(30)}5850`;
    await store.upsertSubscription(sql, { ...base, email: 'digits@acme.example', stripeSubscriptionId: 'sub_digits', apiKey });
    const [row] = await sql`SELECT key_last4 FROM no_slop_gate_subscriptions WHERE stripe_subscription_id = ${'sub_digits'}`;
    assert.equal(String(row.key_last4), '5850');
    const [shown] = await store.describeByEmail(sql, 'digits@acme.example');
    assert.equal(shown.keyHint, `${apiKey.slice(0, 9)}...5850`);
    assert.ok(await store.findActiveByKey(sql, apiKey));
  });

  it('cancel revokes the key; a late active event cannot revive it (out-of-order delivery)', async (t) => {
    if (skipNoPg(t)) return;
    const apiKey = store.generateApiKey();
    const keep = store.generateApiKey();
    await store.upsertSubscription(sql, { ...base, stripeSubscriptionId: 'sub_cancel', apiKey });
    await store.upsertSubscription(sql, { ...base, stripeSubscriptionId: 'sub_keep', apiKey: keep });
    assert.ok(await store.findActiveByKey(sql, apiKey));
    await store.setSubscriptionStatus(sql, 'sub_cancel', 'canceled');
    assert.equal(await store.findActiveByKey(sql, apiKey), null, 'canceled key no longer verifies');
    await store.setSubscriptionStatus(sql, 'sub_cancel', 'active');
    assert.equal(await store.findActiveByKey(sql, apiKey), null, 'a late active event does not revive a canceled key');
    const [cancelled] = await sql`SELECT cancelled_at FROM no_slop_gate_subscriptions WHERE stripe_subscription_id = ${'sub_cancel'}`;
    assert.ok(cancelled.cancelled_at, 'cancelled_at is set');
    assert.ok(await store.findActiveByKey(sql, keep), 'control: the other org key keeps working');
  });

  it('past_due does not verify and recovers to active', async (t) => {
    if (skipNoPg(t)) return;
    const apiKey = store.generateApiKey();
    await store.upsertSubscription(sql, { ...base, stripeSubscriptionId: 'sub_due', apiKey });
    await store.setSubscriptionStatus(sql, 'sub_due', 'past_due');
    assert.equal(await store.findActiveByKey(sql, apiKey), null);
    await store.setSubscriptionStatus(sql, 'sub_due', 'active');
    assert.ok(await store.findActiveByKey(sql, apiKey));
  });

  it('a Stripe retry before delivery replaces the undelivered key; after delivery the key is kept', async (t) => {
    if (skipNoPg(t)) return;
    const first = store.generateApiKey();
    const second = store.generateApiKey();
    await store.upsertSubscription(sql, { ...base, stripeSubscriptionId: 'sub_retry', apiKey: first });
    const retry = await store.upsertSubscription(sql, { ...base, stripeSubscriptionId: 'sub_retry', apiKey: second });
    assert.equal(retry.keyIsCurrent, true, 'undelivered key is replaced by the retry');
    assert.equal(await store.findActiveByKey(sql, first), null);
    assert.ok(await store.findActiveByKey(sql, second));
    assert.equal(await store.markKeyEmailed(sql, 'sub_retry'), true);
    const third = store.generateApiKey();
    const after = await store.upsertSubscription(sql, { ...base, stripeSubscriptionId: 'sub_retry', apiKey: third });
    assert.equal(after.keyIsCurrent, false, 'delivered key is never rotated by a retry');
    assert.ok(after.keyEmailedAt);
    assert.ok(await store.findActiveByKey(sql, second));
    assert.equal(await store.findActiveByKey(sql, third), null);
  });

  it('org-flat: one subscription covers every repo under the owner, and only that owner', async (t) => {
    if (skipNoPg(t)) return;
    await store.upsertSubscription(sql, { ...base, ownerScope: 'github.com/orgflat', stripeSubscriptionId: 'sub_org', apiKey: store.generateApiKey() });
    const a = await store.findActiveByOwner(sql, 'https://github.com/OrgFlat/one');
    const b = await store.findActiveByOwner(sql, 'https://github.com/orgflat/two.git');
    assert.equal(a.stripeSubscriptionId, 'sub_org');
    assert.equal(b.stripeSubscriptionId, 'sub_org');
    assert.equal(await store.findActiveByOwner(sql, 'https://github.com/other/one'), null, 'control: a different owner is not covered');
    assert.equal(await store.findActiveByOwner(sql, 'https://gluecron.com/orgflat/one'), null, 'control: the same name on another host is not covered');
  });

  it('refuses a bad owner and a non-gtns key before touching the database', async () => {
    const fake = () => { throw new Error('the database must not be reached'); };
    await assert.rejects(store.upsertSubscription(fake, { stripeSubscriptionId: 's', ownerScope: 'https://evil.example/x', apiKey: store.generateApiKey() }), /valid owner/);
    await assert.rejects(store.upsertSubscription(fake, { stripeSubscriptionId: 's', ownerScope: 'acme', apiKey: 'gtmcp_x' }), /gtns_ key/);
    assert.equal(await store.findActiveByKey(fake, 'gtmcp_x'), null);
  });

  it('describeByEmail shows prefix and last four, never the key', async (t) => {
    if (skipNoPg(t)) return;
    const apiKey = store.generateApiKey();
    await store.upsertSubscription(sql, { ...base, email: 'Show@Acme.Example', stripeSubscriptionId: 'sub_show', apiKey });
    const rows = await store.describeByEmail(sql, 'show@acme.example');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].keyHint, `${apiKey.slice(0, 9)}...${apiKey.slice(-4)}`);
    assert.ok(!JSON.stringify(rows).includes(apiKey));
    assert.deepEqual(await store.describeByEmail(sql, 'nobody@acme.example'), []);
  });
});

describe('schema behind or unreadable (control pair; never a query, never a grant)', () => {
  const calls = [];
  const sql = (strings) => { calls.push(strings.join('?')); return Promise.resolve([{ stripe_subscription_id: 's', owner_scope: 'github.com/acme', status: 'active', email: null, id: 1 }]); };
  const key = store.generateApiKey();
  const ops = {
    upsertSubscription: () => store.upsertSubscription(sql, { stripeSubscriptionId: 's', ownerScope: 'acme', apiKey: key }),
    findActiveByKey: () => store.findActiveByKey(sql, key),
    findActiveByOwner: () => store.findActiveByOwner(sql, 'acme'),
    setSubscriptionStatus: () => store.setSubscriptionStatus(sql, 's', 'canceled'),
    describeByEmail: () => store.describeByEmail(sql, 'a@acme.example'),
    issueComplimentary: () => store.issueComplimentary(sql, { org: 'acme', label: 'x' }),
    listComplimentary: () => store.listComplimentary(sql),
    revokeComplimentary: () => store.revokeComplimentary(sql, 'complimentary:abc'),
  };

  it('schema current: every operation reaches the table (control)', async () => {
    ledger.at(1);
    try {
      for (const [name, run] of Object.entries(ops)) {
        const before = calls.length;
        await run();
        assert.ok(calls.length > before, `${name} ran its query`);
      }
    } finally { gate.useAdapterForTests(realAdapter); }
  });

  it('schema at 0 or unreadable: every operation throws schema_not_checked and issues no query', async () => {
    try {
      for (const set of [() => ledger.at(0), () => ledger.unreadable()]) {
        set();
        const before = calls.length;
        for (const [name, run] of Object.entries(ops)) {
          await assert.rejects(run, (e) => e.code === 'schema_not_checked', `${name} must not report success`);
        }
        assert.equal(calls.length, before);
      }
    } finally { gate.useAdapterForTests(realAdapter); }
  });

  it('the store source holds no CREATE TABLE and no ALTER TABLE', () => {
    const src = require('node:fs').readFileSync(require.resolve('../website/app/lib/no-slop-gate-store'), 'utf8');
    assert.doesNotMatch(src, /CREATE\s+TABLE|ALTER\s+TABLE/i);
  });
});
