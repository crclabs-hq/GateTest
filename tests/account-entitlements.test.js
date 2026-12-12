'use strict';

// GT-C.6: account_entitlements store, pack/bundle fulfilment, revocation and signed licences,
// against a REAL local PostgreSQL (NOT CHECKED, said aloud, when the server binaries are absent).
// Control pairs: M&A bundle grants both packs / a single pack grants one; cancel revokes the
// cancelled subscription / leaves another active; another account sees nothing.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const ful = require('../src/core/account-entitlements');
const store = ful;
const catalog = require('../website/app/lib/product-catalog.ts');
const { issuePackLicence, verifyPackLicence } = require('../src/core/pack-licence');

const MIGRATION = path.join(__dirname, '..', 'website', 'migrations', 'schema', '0024_account_entitlements.sql');
const kp = crypto.generateKeyPairSync('ed25519');
const PRIV = kp.privateKey.export({ type: 'pkcs8', format: 'pem' });
const PUB = kp.publicKey.export({ type: 'spki', format: 'pem' });
const quiet = { error() {} };

let pg;
let sql;
before(async () => {
  pg = startLocalPg();
  if (!pg.available) return;
  sql = pg.sql;
  const text = fs.readFileSync(MIGRATION, 'utf8').split('--#').map((x) => `${x.trim()};`).join('\n');
  const r = await pg.runScript(text);
  if (r.code !== 0) throw new Error(`migration 0024: ${r.err}`);
});
after(() => { if (pg && pg.available) pg.stop(); });
const skip = (t) => { if (pg && pg.available) return false; t.skip(`NOT CHECKED: ${pg && pg.reason}`); return true; };

const session = (over, meta) => ({ id: 'cs_1', subscription: null, metadata: { product: 'pack', sku: 'ma-bundle', account: 'github.com/acme', ...meta }, ...over });

describe('catalog expansion (no database)', () => {
  it('expands the M&A bundle to both packs, a single pack to itself, a suite to its packs, an audit to none', () => {
    assert.deepEqual(ful.packsForSku('ma-bundle', catalog).sort(), ['mergers-dataroom', 'tech-dd-license']);
    assert.deepEqual(ful.packsForSku('tech-dd-license', catalog), ['tech-dd-license']);
    assert.ok(ful.packsForSku('agency-wp', catalog).includes('wordpress-agency'));
    assert.equal(ful.packsForSku('quick', catalog), null);
    assert.equal(ful.packsForSku('nope', catalog), null);
  });
  it('isPackSession is true only for product=pack', () => {
    assert.equal(ful.isPackSession(session()), true);
    assert.equal(ful.isPackSession({ metadata: { product: 'no-slop-gate' } }), false);
  });
});

describe('signed pack licence', () => {
  it('verifies for its own account and pack, and fails for another pack, a wrong key and a tampered payload', () => {
    const env = issuePackLicence({ accountScope: 'github.com/acme', packId: 'tech-dd-license' }, PRIV);
    assert.equal(verifyPackLicence(env, PUB, { accountScope: 'github.com/acme', packId: 'tech-dd-license' }).ok, true);
    assert.equal(verifyPackLicence(env, PUB, { accountScope: 'github.com/acme', packId: 'mergers-dataroom' }).ok, false);
    assert.equal(verifyPackLicence(env, PUB, { accountScope: 'github.com/other', packId: 'tech-dd-license' }).ok, false);
    const other = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
    assert.equal(verifyPackLicence(env, other, { accountScope: 'github.com/acme', packId: 'tech-dd-license' }).ok, false);
    const bad = { ...env, payload: Buffer.from('{}').toString('base64') };
    assert.equal(verifyPackLicence(bad, PUB, { accountScope: 'github.com/acme', packId: 'tech-dd-license' }).ok, false);
  });
});

describe('fulfilment and revocation (real PostgreSQL)', () => {
  it('M&A bundle grants tech-dd-license and mergers-dataroom, each with a verifiable licence; another account sees nothing', async (t) => {
    if (skip(t)) return;
    const r = await ful.fulfilPackCheckout({ session: session({ id: 'cs_bundle' }), sql, catalog, env: { [ful.SIGNING_ENV]: PRIV }, log: quiet });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.granted.sort(), ['mergers-dataroom', 'tech-dd-license']);
    assert.equal(r.body.licensed, true);
    assert.deepEqual(await store.listActivePacks(sql, 'github.com/acme'), ['mergers-dataroom', 'tech-dd-license']);
    assert.deepEqual(await store.listActivePacks(sql, 'github.com/other'), []);
    assert.equal(await store.hasEntitlement(sql, 'github.com/other', 'tech-dd-license'), false);
    const row = (await sql`SELECT licence FROM account_entitlements WHERE stripe_session_id = ${'cs_bundle'} AND pack_id = ${'tech-dd-license'}`)[0];
    const licence = typeof row.licence === 'string' ? JSON.parse(row.licence) : row.licence;
    assert.equal(verifyPackLicence(licence, PUB, { accountScope: 'github.com/acme', packId: 'tech-dd-license' }).ok, true);
  });

  it('is idempotent on a Stripe retry, and a single-pack purchase grants only that pack', async (t) => {
    if (skip(t)) return;
    await ful.fulfilPackCheckout({ session: session({ id: 'cs_bundle' }), sql, catalog, env: {}, log: quiet });
    const n = (await sql`SELECT COUNT(*)::int AS n FROM account_entitlements WHERE stripe_session_id = ${'cs_bundle'}`)[0].n;
    assert.equal(n, 2);
    const r = await ful.fulfilPackCheckout({ session: session({ id: 'cs_one' }, { sku: 'tech-dd-license', account: 'github.com/solo' }), sql, catalog, env: {}, log: quiet });
    assert.deepEqual(r.body.granted, ['tech-dd-license']);
    assert.equal(r.body.licensed, false);
    assert.deepEqual(await store.listActivePacks(sql, 'github.com/solo'), ['tech-dd-license']);
  });

  it('cancelling a monthly pack revokes it, leaves another subscription active, and revoking twice changes nothing', async (t) => {
    if (skip(t)) return;
    await ful.fulfilPackCheckout({ session: session({ id: 'cs_m1', subscription: 'sub_a' }, { sku: 'agency-wp', account: 'github.com/agency' }), sql, catalog, env: {}, log: quiet });
    await ful.fulfilPackCheckout({ session: session({ id: 'cs_m2', subscription: 'sub_b' }, { sku: 'appsec-cloud', account: 'github.com/agency' }), sql, catalog, env: {}, log: quiet });
    assert.ok((await store.listActivePacks(sql, 'github.com/agency')).includes('wordpress-agency'));
    const revoked = await ful.revokeBySubscription(sql, 'sub_a');
    assert.ok(revoked.includes('wordpress-agency'));
    const after = await store.listActivePacks(sql, 'github.com/agency');
    assert.equal(after.includes('wordpress-agency'), false);
    assert.ok(after.includes('polyglot-appsec'));
    assert.deepEqual(await ful.revokeBySubscription(sql, 'sub_a'), []);
    assert.deepEqual((await store.listActivePacks(sql, 'github.com/acme')).length, 2);
  });

  it('refuses a missing account or an unknown SKU without granting anything', async (t) => {
    if (skip(t)) return;
    const before_ = (await sql`SELECT COUNT(*)::int AS n FROM account_entitlements`)[0].n;
    const a = await ful.fulfilPackCheckout({ session: session({ id: 'cs_x' }, { account: '' }), sql, catalog, env: {}, log: quiet });
    const b = await ful.fulfilPackCheckout({ session: session({ id: 'cs_y' }, { sku: 'quick' }), sql, catalog, env: {}, log: quiet });
    assert.equal(a.body.note, 'missing_account');
    assert.equal(b.body.note, 'unknown_pack_sku');
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM account_entitlements`)[0].n, before_);
  });

  it('KI 263 control pair: revocationEpoch advances per revoked session and a replayed fulfilment never resurrects a revoked entitlement', async (t) => {
    if (skip(t)) return;
    const scope = 'github.com/epoch-co';
    assert.deepEqual(await store.revocationEpoch(sql, scope, ['wordpress-agency'], 'sub_ep1'), { epoch: 0, revokedSessions: [] });
    await ful.fulfilPackCheckout({ session: session({ id: 'cs_ep_1', subscription: 'sub_ep1' }, { sku: 'agency-wp', account: scope }), sql, catalog, env: {}, log: quiet });
    assert.deepEqual(await store.revocationEpoch(sql, scope, ['wordpress-agency'], 'sub_ep1'), { epoch: 0, revokedSessions: [] });
    await ful.revokeBySubscription(sql, 'sub_ep1');
    assert.deepEqual(await store.revocationEpoch(sql, scope, ['wordpress-agency'], 'sub_ep1'), { epoch: 1, revokedSessions: ['cs_ep_1'] });
    assert.deepEqual(await store.revocationEpoch(sql, 'github.com/other', ['wordpress-agency'], 'sub_ep1'), { epoch: 0, revokedSessions: [] }, 'control: other account unaffected');

    // Replaying the revoked session (even with signing key set) must not resurrect it, populate licence, or report licensed:true.
    const replay = await ful.fulfilPackCheckout({ session: session({ id: 'cs_ep_1', subscription: 'sub_ep1' }, { sku: 'agency-wp', account: scope }), sql, catalog, env: { [ful.SIGNING_ENV]: PRIV }, log: quiet });
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body.granted, []);
    assert.equal(replay.body.licensed, false);
    assert.ok(replay.body.revoked.includes('wordpress-agency'));
    assert.deepEqual(await store.listActivePacks(sql, scope), []);
    const webFul = require('../website/app/lib/account-entitlements-fulfilment');
    const webReplay = await webFul.fulfilPackCheckout({ session: session({ id: 'cs_ep_1', subscription: 'sub_ep1' }, { sku: 'agency-wp', account: scope }), sql, catalog, env: { [ful.SIGNING_ENV]: PRIV }, log: quiet });
    assert.equal(webReplay.status, 200);
    assert.deepEqual(webReplay.body.granted, []);
    assert.equal(webReplay.body.licensed, false);
    assert.ok(webReplay.body.revoked.includes('wordpress-agency'));
    const revokedRows = await sql`SELECT status, licence FROM account_entitlements WHERE stripe_session_id = 'cs_ep_1'`;
    assert.ok(revokedRows.length > 0 && revokedRows.every((r) => r.status === 'revoked' && r.licence === null), 'revoked rows stay revoked with NULL licence');

    // Control: a fresh session with signing key grants cleanly, stays active, and reports licensed:true.
    const fresh = await ful.fulfilPackCheckout({ session: session({ id: 'cs_ep_2', subscription: 'sub_ep2' }, { sku: 'agency-wp', account: scope }), sql, catalog, env: { [ful.SIGNING_ENV]: PRIV }, log: quiet });
    assert.equal(fresh.status, 200);
    assert.ok(fresh.body.granted.includes('wordpress-agency'));
    assert.equal(fresh.body.licensed, true);
    assert.deepEqual(fresh.body.revoked, undefined);
    assert.ok((await store.listActivePacks(sql, scope)).includes('wordpress-agency'));
  });
});

describe('normalizeAccountScope (org and email scopes)', () => {
  it('accepts org/host and email scopes and rejects traversal, URL-to-email confusion, or malformed scopes', () => {
    assert.equal(store.normalizeAccountScope('https://GitHub.com/Acme/'), 'github.com/acme');
    assert.equal(store.normalizeAccountScope('  Dev+CI@Acme.Example '), 'dev+ci@acme.example');
    assert.equal(store.normalizeAccountScope('https://dev@acme.example/'), null);
    assert.equal(store.normalizeAccountScope('http://victim@acme.example'), null);
    assert.equal(store.normalizeAccountScope('dev@acme.example/'), null);
    assert.equal(store.normalizeAccountScope('../etc'), null);
    assert.equal(store.normalizeAccountScope('a/../b'), null);
    assert.equal(store.normalizeAccountScope('bad@nodot'), null);
    assert.equal(store.normalizeAccountScope('a@b@c.com'), null);
  });
});

describe('webhook entries', () => {
  it('handlePackCheckout answers null for a non-pack session (control) and a result for a pack session', async (t) => {
    assert.equal(await ful.handlePackCheckout({ metadata: { product: 'no-slop-gate' } }, null), null);
    if (skip(t)) return;
    const r = await ful.handlePackCheckout({ ...session({ id: 'cs_hook' }, { account: '' }), payment_status: 'paid' }, sql, catalog);
    assert.equal(r.body.note, 'missing_account');
    const unpaid = await ful.handlePackCheckout({ ...session({ id: 'cs_hook2' }, { account: '' }), payment_status: 'unpaid' }, sql, catalog);
    assert.equal(unpaid.body.note, 'awaiting_payment');
  });
  it('revokeOnCancel is true on success and false (logged) when the store throws', async () => {
    assert.equal(await ful.revokeOnCancel('sub_none', async () => []), true);
    assert.equal(await ful.revokeOnCancel('sub_none', async () => { throw new Error('db down'); }), false);
  });
});
