'use strict';

// =============================================================================
// HOSTED MCP KEYS ARE STORED AS A HASH, ON A REAL POSTGRESQL (migration 0011)
// A plaintext row from before the change is backfilled by the migration's own SQL, and the
// application's hash must equal the database's: the same key keeps verifying. Every rule has
// its control: a wrong key does not verify; a new key does; the raw key is in no column; a
// rotated key replaces the old one; the hosted validate route answers from the hash.
// When no PostgreSQL is installed the suite says NOT CHECKED (never a pass).
// =============================================================================

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');
const store = require('../website/app/lib/mcp-subscription-store');
const { hashCredential } = require('../website/app/lib/credential-hash');

const SCHEMA_DIR = path.join(__dirname, '..', 'website', 'migrations', 'schema');
const LEGACY = 'gtmcp_' + 'ab'.repeat(32);
const LEGACY_B = 'gtmcp_' + 'cd'.repeat(32);
let pg;
let adapter;
let tmp;

/** Every column of one subscription row, as one string: where a raw key would show if it were stored. */
const everything = async (sub) => JSON.stringify((await pg.sql`SELECT row_to_json(m) AS r FROM mcp_subscriptions m WHERE stripe_subscription_id = ${sub}`)[0].r);

before(async () => {
  pg = startLocalPg();
  if (!pg.available) return;
  adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
  // The schema as it was before this change: migrations 0001..0010 only.
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-hash-'));
  // "Before this change" is every migration numbered below 0011. The runner refuses a gap, so a
  // later migration (0012+) must be left out too, not just 0011 itself: copying 0012 without 0011
  // made the runner answer not_checked ("expected 0011, found 0012") and cancelled all ten subtests.
  const before0011 = fs.readdirSync(SCHEMA_DIR).filter((n) => /^\d{4}_/.test(n) && Number(n.slice(0, 4)) < 11);
  for (const f of before0011) fs.copyFileSync(path.join(SCHEMA_DIR, f), path.join(tmp, f));
  const first = await runMigrations(adapter, tmp);
  assert.equal(first.status, 'applied', `pre-0011 schema did not apply: ${JSON.stringify(first.notChecked || first)}`);
  await pg.sql`INSERT INTO mcp_subscriptions (stripe_subscription_id, api_key, status, customer_email) VALUES ('sub_legacy', ${LEGACY}, 'active', 'old@acme.example')`;
  await pg.sql`INSERT INTO mcp_subscriptions (stripe_subscription_id, api_key, status) VALUES ('sub_legacy_b', ${LEGACY_B}, 'canceled')`;
  const second = await runMigrations(adapter, SCHEMA_DIR); // 0011 (and anything after it) on top of live rows
  assert.equal(second.status, 'applied', `0011 over live rows did not apply: ${JSON.stringify(second.notChecked || second)}`);
  gate.useAdapterForTests(adapter);
});
after(() => {
  gate.useAdapterForTests(null);
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  if (pg && pg.available) pg.stop();
});
const skip = (t) => {
  if (pg && pg.available) return false;
  t.skip(`NOT CHECKED: ${pg && pg.reason}`);
  return true;
};

describe('migration 0011 over existing plaintext rows', () => {
  it('the database digest equals the application digest, so a legacy key still verifies', async (t) => {
    if (skip(t)) return;
    const [row] = await pg.sql`SELECT api_key, api_key_hash, api_key_prefix, key_emailed_at FROM mcp_subscriptions WHERE stripe_subscription_id = 'sub_legacy'`;
    assert.equal(row.api_key_hash, hashCredential(LEGACY));
    assert.equal(row.api_key_prefix, LEGACY.slice(0, 10));
    assert.ok(row.key_emailed_at, 'a key issued before the change counts as delivered');
    assert.equal(row.api_key, LEGACY, 'the raw column is kept populated in this migration (rollback-safe); a follow-up nulls it');
    assert.equal((await store.findByApiKey(pg.sql, LEGACY)).status, 'active');
    assert.equal((await store.findByApiKey(pg.sql, LEGACY_B)).status, 'canceled');
  });
  it('control: a wrong key, an unknown key and the hash itself do not verify', async (t) => {
    if (skip(t)) return;
    assert.equal(await store.findByApiKey(pg.sql, 'gtmcp_' + 'ee'.repeat(32)), null);
    assert.equal(await store.findByApiKey(pg.sql, LEGACY.slice(0, -1) + '0'), null);
    assert.equal(await store.findByApiKey(pg.sql, hashCredential(LEGACY)), null, 'presenting the stored digest is not the key');
  });
  it('control: the lookup never reads api_key (a row with only a hash verifies)', async (t) => {
    if (skip(t)) return;
    const k = store.generateApiKey();
    await pg.sql`INSERT INTO mcp_subscriptions (stripe_subscription_id, api_key_hash, status) VALUES ('sub_hash_only', ${hashCredential(k)}, 'active')`;
    assert.equal((await store.findByApiKey(pg.sql, k)).status, 'active');
  });
});

describe('the deploy window: the build still serving inserts the old shape after 0011', () => {
  it('an old-shape row (api_key only) is hashed by the trigger and verifies under the new lookup', async (t) => {
    if (skip(t)) return;
    const k = store.generateApiKey();
    await pg.sql`INSERT INTO mcp_subscriptions (stripe_subscription_id, api_key, status, customer_email) VALUES ('sub_window', ${k}, 'active', 'w@acme.example')`;
    assert.equal((await store.findByApiKey(pg.sql, k)).customerEmail, 'w@acme.example', 'the key the old build e-mailed works');
    const [row] = await pg.sql`SELECT api_key_hash, api_key_prefix, key_emailed_at FROM mcp_subscriptions WHERE stripe_subscription_id = 'sub_window'`;
    assert.equal(row.api_key_hash, hashCredential(k));
    assert.equal(row.api_key_prefix, k.slice(0, 10));
    assert.ok(row.key_emailed_at, 'the old build e-mails synchronously on insert: counted delivered');
  });
  it('a webhook retry on that row never rotates the delivered key', async (t) => {
    if (skip(t)) return;
    const k = store.generateApiKey();
    await pg.sql`INSERT INTO mcp_subscriptions (stripe_subscription_id, api_key, status) VALUES ('sub_window2', ${k}, 'active')`;
    const replay = await store.upsertMcpSubscription(pg.sql, { stripeSubscriptionId: 'sub_window2', apiKey: store.generateApiKey() });
    assert.equal(replay.keyIsCurrent, false);
    assert.ok(await store.findByApiKey(pg.sql, k), 'the delivered key still works');
  });
  it('control: a new-build insert that supplies its hash is untouched (no raw key, not marked delivered)', async (t) => {
    if (skip(t)) return;
    const k = store.generateApiKey();
    await store.upsertMcpSubscription(pg.sql, { stripeSubscriptionId: 'sub_window3', apiKey: k });
    const [row] = await pg.sql`SELECT api_key, key_emailed_at FROM mcp_subscriptions WHERE stripe_subscription_id = 'sub_window3'`;
    assert.equal(row.api_key, null);
    assert.equal(row.key_emailed_at, null);
  });
});

describe('a key issued after the change', () => {
  it('verifies, and the raw key is in no column', async (t) => {
    if (skip(t)) return;
    const k = store.generateApiKey();
    const row = await store.upsertMcpSubscription(pg.sql, { stripeSubscriptionId: 'sub_new', apiKey: k, status: 'active', customerEmail: 'n@acme.example' });
    assert.equal(row.keyIsCurrent, true);
    assert.equal(row.keyEmailedAt, null);
    assert.equal((await store.findByApiKey(pg.sql, k)).customerEmail, 'n@acme.example');
    assert.equal((await store.findByApiKey(pg.sql, store.generateApiKey())), null, 'control: another key does not');
    const all = await everything('sub_new');
    assert.ok(!all.includes(k), 'raw key absent');
    assert.ok(!all.includes(k.slice(10)), 'not even its tail');
    assert.ok(all.includes(k.slice(0, 10)), 'the 10-character prefix is there for support');
    assert.equal((await pg.sql`SELECT api_key FROM mcp_subscriptions WHERE stripe_subscription_id = 'sub_new'`)[0].api_key, null);
  });
  it('an undelivered key is replaced by a retry; a delivered one is never replaced by a replay', async (t) => {
    if (skip(t)) return;
    const k1 = store.generateApiKey();
    const k2 = store.generateApiKey();
    await store.upsertMcpSubscription(pg.sql, { stripeSubscriptionId: 'sub_retry', apiKey: k1 });
    const retry = await store.upsertMcpSubscription(pg.sql, { stripeSubscriptionId: 'sub_retry', apiKey: k2 });
    assert.equal(retry.keyIsCurrent, true);
    assert.equal(await store.findByApiKey(pg.sql, k1), null, 'the undelivered key is gone');
    assert.ok(await store.findByApiKey(pg.sql, k2));
    await store.markKeyEmailed(pg.sql, 'sub_retry');
    const replay = await store.upsertMcpSubscription(pg.sql, { stripeSubscriptionId: 'sub_retry', apiKey: store.generateApiKey() });
    assert.equal(replay.keyIsCurrent, false);
    assert.ok(replay.keyEmailedAt);
    assert.ok(await store.findByApiKey(pg.sql, k2), 'control: the delivered key still works');
  });
});

describe('the lost-key path: rotation', () => {
  it('issues a new key, the old stops verifying, the list shows only a prefix', async (t) => {
    if (skip(t)) return;
    const rotated = await store.rotateMcpKey(pg.sql, 'sub_legacy');
    assert.equal(rotated.customerEmail, 'old@acme.example');
    assert.match(rotated.apiKey, /^gtmcp_[0-9a-f]{64}$/);
    assert.equal(await store.findByApiKey(pg.sql, LEGACY), null, 'the old key no longer verifies');
    assert.equal((await store.findByApiKey(pg.sql, rotated.apiKey)).status, 'active');
    assert.equal(await store.rotateMcpKey(pg.sql, 'sub_does_not_exist'), null);
    const listed = JSON.stringify(await store.listMcpSubscriptions(pg.sql));
    assert.ok(!listed.includes(rotated.apiKey) && !listed.includes(hashCredential(rotated.apiKey)));
    assert.ok(listed.includes(rotated.apiKey.slice(0, 10) + '...'));
  });
});

describe('the hosted validate route, on the real store', () => {
  it('answers from the hash: active valid, canceled and unknown not', async (t) => {
    if (skip(t)) return;
    const mod = loadTsRoute('app/api/mcp/validate/route.ts', {
      'next/server': { NextResponse: { json: (body, init = {}) => ({ body, status: init.status || 200 }) } },
      '@/app/lib/db': { getDb: () => pg.sql },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
    });
    const post = (key) => {
      const body = JSON.stringify({ key });
      return { url: 'http://x/api/mcp/validate', headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(Buffer.byteLength(body)) : null) }, text: async () => body };
    };
    const fresh = store.generateApiKey();
    await store.upsertMcpSubscription(pg.sql, { stripeSubscriptionId: 'sub_route', apiKey: fresh });
    assert.deepEqual((await mod.POST(post(fresh))).body, { valid: true });
    assert.deepEqual((await mod.POST(post(LEGACY_B))).body, { valid: false }, 'a canceled legacy key');
    assert.deepEqual((await mod.POST(post(store.generateApiKey()))).body, { valid: false });
    await store.setMcpSubscriptionStatus(pg.sql, 'sub_route', 'canceled');
    assert.deepEqual((await mod.POST(post(fresh))).body, { valid: false });
  });
});
