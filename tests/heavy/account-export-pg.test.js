'use strict';

/**
 * GT-C.12 account export on real PostgreSQL 16: the export runs the REAL queries
 * against a NOBYPASSRLS role with one pooled connection, so tenant scoping is the
 * database's, not a fake's. Control pair: A's export holds A's findings (positive),
 * B's export holds none of A's rows, ids or paths (negative).
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { startLocalPg } = require('../helpers/pg-local');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');
const { createSql, closePools } = require('../../website/app/lib/db-driver');
const X = require('../../src/core/export-account')
const { withTenantTransaction } = require('../../website/app/lib/tenant-rls');
const C = require('../../website/app/api/account/cancel/cancel-core');
const packFulfil = require('../../website/app/lib/account-entitlements-fulfilment');
const packCatalog = require('../../website/app/lib/product-catalog.ts');
const { addPackToSubscription } = require('../../website/app/lib/pack-addon');
const openCatalog = { ...packCatalog, ALL_SKUS: packCatalog.ALL_SKUS.map((x) => (x.id === 'appsec-cloud' ? { ...x, sale: 'checkout' } : x)) };

const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATIONS_DIR = path.join(ROOT, 'website', 'migrations', 'schema');
const PG_ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };
const A = 'tenant-a@acme.test';
const B = 'tenant-b@other.test';

const pg = startLocalPg();
const pgRequired = process.env.GATETEST_REQUIRE_PG === '1';
const pgSuite = pg.available
  ? describe
  : (name) => describe(name, () => {
    it(`NOT CHECKED when local PostgreSQL is absent (${pg.reason})`, () => {
      if (pgRequired) assert.fail(`GATETEST_REQUIRE_PG=1 but NOT CHECKED: ${pg.reason}`);
      assert.equal(pg.available, false);
    });
  });

const results = (file) => JSON.stringify({ modules: [{ name: 'secrets', checks: [
  { name: 'hardcoded-key', passed: false, severity: 'error', details: { message: `key in ${file}`, file, line: 3 } },
] }] });

pgSuite('GT-C.12: account export tenant scoping on real PostgreSQL 16 (poolMax=1)', () => {
  const DB_NAME = 'gt_account_export';
  const roleUrl = (role) => pg.urlFor(DB_NAME).replace('//gt@', `//${role}@`);
  let appSql;

  before(async () => {
    const setup = await pg.runScript(`
      CREATE ROLE gatetest_migrator_ax LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      CREATE ROLE gatetest_app_ax LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
      ALTER ROLE gatetest_app_ax SET app.rls_enforce = 'strict';
      CREATE DATABASE ${DB_NAME} OWNER gatetest_migrator_ax;
    `);
    assert.equal(setup.code, 0, setup.err);
    const harden = await pg.runScript(`
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      ALTER SCHEMA public OWNER TO gatetest_migrator_ax;
      GRANT USAGE, CREATE ON SCHEMA public TO gatetest_migrator_ax;
      GRANT CONNECT ON DATABASE ${DB_NAME} TO gatetest_app_ax;
      GRANT USAGE ON SCHEMA public TO gatetest_app_ax;
      REVOKE CREATE ON SCHEMA public FROM gatetest_app_ax;
    `, ['-d', DB_NAME]);
    assert.equal(harden.code, 0, harden.err);
    const migratorAdapter = fromUrl(roleUrl('gatetest_migrator_ax'), PG_ENV);
    const mig = await runMigrations(migratorAdapter, MIGRATIONS_DIR);
    assert.equal(mig.status, 'applied', JSON.stringify(mig));
    gate.useAdapterForTests(migratorAdapter);
    const grant = await pg.runScript(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO gatetest_app_ax;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gatetest_app_ax;
    `, ['-d', DB_NAME, '-U', 'gatetest_migrator_ax']);
    assert.equal(grant.code, 0, grant.err);

    const migratorSql = createSql(roleUrl('gatetest_migrator_ax'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '2' });
    appSql = createSql(roleUrl('gatetest_app_ax'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '1' });
    await migratorSql`INSERT INTO public.scans (id, session_id, customer_email, repo_url, tier, status, score, results) VALUES
      ('scan-a1', 'sess-a1', ${A}, 'https://github.com/acme/alpha', 'full', 'completed', 92, ${results('a.js')}::jsonb),
      ('scan-a2', 'sess-a2', ${A}, 'https://github.com/acme/gamma', 'full', 'completed', 90, ${results('c.js')}::jsonb),
      ('scan-b1', 'sess-b1', ${B}, 'https://github.com/other/beta', 'full', 'completed', 84, ${results('SECRET-OTHER.js')}::jsonb)`;
    await migratorSql`INSERT INTO public.customers (id, email, github_login) VALUES ('cust-a', ${A}, 'acme-a'), ('cust-b', ${B}, 'other-b')`;
    await migratorSql`INSERT INTO public.continuous_subscriptions (stripe_subscription_id, stripe_customer_id, customer_email, repo_url, status, current_period_end) VALUES
      ('sub_AAAA1111', 'cus_AAAA111111', ${A}, 'https://github.com/acme/alpha', 'active', now()), ('sub_BBBB2222', 'cus_BBBB222222', ${B}, 'https://github.com/other/beta', 'active', now())`;
    const seedPack = async (session) => {
      const r = await packFulfil.fulfilPackCheckout({ session, sql: migratorSql, env: {}, catalog: packCatalog, log: { error() {} } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.ok(Array.isArray(r.body.granted) && r.body.granted.length > 0, JSON.stringify(r.body));
    };
    await seedPack({ id: 'cs_pack_only', subscription: 'sub_pack_only_1', customer: 'cus_PACKONLY1234', customer_email: '   ', customer_details: { email: 'PackOnly@Acme.test' }, metadata: { product: 'pack', sku: 'agency-wp', account: 'pack-only-org' } });
    await seedPack({ id: 'cs_onetime_only', subscription: null, customer: 'cus_ONETIME9999', customer_email: 'onetime@acme.test', metadata: { product: 'pack', sku: 'tech-dd-license', account: 'onetime-only-org' } });
    await seedPack({ id: 'cs_revoked_only', subscription: 'sub_pack_rev_1', customer: 'cus_REVOKED9999', customer_email: 'revoked@acme.test', metadata: { product: 'pack', sku: 'appsec-cloud', account: 'revoked-only-org' } });
    assert.equal(await packFulfil.revokeOnCancel('sub_pack_rev_1', migratorSql, { error() {} }), true);
    await seedPack({ id: 'cs_shared_a', subscription: 'sub_pack_shared_a', customer: 'cus_AAAA111111', customer_email: A, metadata: { product: 'pack', sku: 'agency-wp', account: 'acme-a' } });
    await seedPack({ id: 'cs_alice_victim', subscription: 'sub_alice_victim', customer: 'cus_ALICEVICTIM1', customer_email: 'alice@victim.test', metadata: { product: 'pack', sku: 'agency-wp', account: 'alice' } });
    await seedPack({ id: 'cs_legacy_null', subscription: 'sub_legacy_null', customer: 'cus_LEGACYNULL11', metadata: { product: 'pack', sku: 'agency-wp', account: 'legacy-alice' } });
    await migratorSql.end?.();
  });

  after(async () => { gate.useAdapterForTests(null); await closePools(); pg.stop(); });

  it('tenant A: export holds A findings (positive control) and nothing of B', async () => {
    const plan = await X.planExport({ state: 'verified', email: ` ${A.toUpperCase()} ` }, 'json', appSql, { withTenantTransaction });
    assert.equal(plan.status, 200);
    assert.deepEqual(plan.body.scans.map((s) => s.id).sort(), ['scan-a1', 'scan-a2']);
    assert.equal(plan.body.counts.findings, 2);
    assert.deepEqual(plan.body.subscriptions.map((s) => s.stripe_subscription_id), ['sub_AAAA1111']);
    const blob = JSON.stringify(plan.body);
    for (const leak of ['SECRET-OTHER', 'scan-b1', 'sub_BBBB2222', B, 'other/beta']) assert.ok(!blob.includes(leak), `leaked ${leak}`);
  });

  it('tenant B (same pooled connection): none of A, and SARIF is B-only', async () => {
    const json = await X.planExport({ state: 'verified', email: B }, 'json', appSql, { withTenantTransaction });
    assert.deepEqual(json.body.scans.map((s) => s.id), ['scan-b1']);
    const sarif = await X.planExport({ state: 'verified', email: B }, 'sarif', appSql, { withTenantTransaction });
    assert.equal(sarif.status, 200);
    const blob = JSON.stringify(sarif.body);
    assert.ok(blob.includes('SECRET-OTHER.js'));
    for (const leak of ['a.js', 'c.js', 'scan-a1', 'sub_AAAA1111', 'acme/alpha']) assert.ok(!blob.includes(leak), `leaked ${leak}`);
  });

  it('an unknown tenant exports nothing', async () => {
    const plan = await X.planExport({ state: 'verified', email: 'nobody@nowhere.test' }, 'json', appSql, { withTenantTransaction });
    assert.equal(plan.body.counts.scans, 0);
  });

  it('cancel: A reaches only A portal customer on the real DB; B and unknown tenants are untouched', async () => {
    const calls = [];
    const stripe = async (method, p, body) => { calls.push(`${method} ${p} ${new URLSearchParams(body).get('customer')}`); return { url: 'https://billing.stripe.test/p/x' }; };
    const a = await C.openCancelPortal(appSql, ` ${A.toUpperCase()} `, stripe, 'https://gatetest.test');
    assert.equal(a.state, 'portal');
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^POST \/v1\/billing_portal\/sessions cus_/);
    const b = await C.findPortalCustomers(appSql, B);
    assert.equal(b.length, 1);
    assert.ok(!calls[0].endsWith(b[0].customerId), 'B customer never reached');
    const none = await C.openCancelPortal(appSql, 'nobody@nowhere.test', stripe, 'https://gatetest.test');
    assert.equal(none.state, 'none');
    assert.equal(calls.length, 1, 'no Stripe call for an unknown tenant');
  });

  it('cancel: pack-only tenant reaches its active recurring pack portal on real PG; one-time, revoked, and login-colliding attackers stay isolated', async () => {
    const calls = [];
    const stripe = async (method, p, body) => { calls.push(`${method} ${p} ${new URLSearchParams(body).get('customer')}`); return { url: `https://billing.stripe.test/p/${calls.length}` }; };
    const packOnly = await C.openCancelPortal(appSql, 'packonly@acme.test', stripe, 'https://gatetest.test');
    assert.equal(packOnly.state, 'portal');
    assert.deepEqual(packOnly.portals, [{ product: 'packs', url: 'https://billing.stripe.test/p/1' }]);
    assert.deepEqual(calls, ['POST /v1/billing_portal/sessions cus_PACKONLY1234']);
    const oneTime = await C.openCancelPortal(appSql, 'onetime@acme.test', stripe, 'https://gatetest.test');
    assert.equal(oneTime.state, 'none');
    const revoked = await C.openCancelPortal(appSql, 'revoked@acme.test', stripe, 'https://gatetest.test');
    assert.equal(revoked.state, 'none');
    const attacker = await C.openCancelPortal(appSql, 'alice@attacker.test', stripe, 'https://gatetest.test');
    assert.equal(attacker.state, 'none', 'same local-part login (alice) must never reach victim portal');
    assert.equal(calls.length, 1, 'no Stripe call for one-time, revoked, or colliding-login attacker');
    const victim = await C.openCancelPortal(appSql, 'alice@victim.test', stripe, 'https://gatetest.test');
    assert.equal(victim.state, 'portal');
    assert.equal(calls[1], 'POST /v1/billing_portal/sessions cus_ALICEVICTIM1');
    const dedup = await C.openCancelPortal(appSql, A, stripe, 'https://gatetest.test');
    assert.equal(dedup.state, 'portal');
    assert.equal(dedup.portals.length, 1, 'shared cus_AAAA111111 deduplicated across continuous and packs');
  });

  it('add-on -> cancel security control pair on real PG: login-colliding attacker cannot hijack victim or legacy NULL-email subscription; verified owner succeeds', async () => {
    const appsec = openCatalog.ALL_SKUS.find((x) => x.id === 'appsec-cloud');
    const stripeCalls = [];
    const stripe = async (method, p, body) => {
      stripeCalls.push([method, p, body]);
      if (p.startsWith('/v1/prices')) return { data: [{ id: 'price_appsec', unit_amount: appsec.priceCents, recurring: { interval: 'month' } }] };
      if (p.startsWith('/v1/subscriptions/')) return { status: 'active', customer: 'cus_ALICEVICTIM1' };
      if (p.startsWith('/v1/subscription_items')) return method === 'GET' ? { data: [{ id: 'si_owner_1', price: { id: 'price_appsec' } }] } : { id: 'si_owner_1', price: { id: 'price_appsec' } };
      return { url: 'https://billing.stripe.test/p/alice' };
    };
    // Attacker has same login ('alice') as victim and attempts add-on to stamp attacker email onto victim's cus_ALICEVICTIM1
    const attack = await addPackToSubscription({ sku: 'appsec-cloud', account: 'alice', customerEmail: 'alice@attacker.test', sql: appSql, stripeRequest: stripe, catalog: openCatalog, env: {}, log: { error() {} } });
    assert.equal(attack.status, 404);
    assert.equal(attack.body.code, 'addon_no_subscription');
    const attackLegacy = await addPackToSubscription({ sku: 'appsec-cloud', account: 'legacy-alice', customerEmail: 'alice@attacker.test', sql: appSql, stripeRequest: stripe, catalog: openCatalog, env: {}, log: { error() {} } });
    assert.equal(attackLegacy.status, 404);
    assert.equal(stripeCalls.length, 0, 'zero Stripe calls on cross-tenant or legacy NULL-email add-on attempt');
    const portalAfterAttack = await C.openCancelPortal(appSql, 'alice@attacker.test', stripe, 'https://gatetest.test');
    assert.equal(portalAfterAttack.state, 'none');
    assert.equal(stripeCalls.length, 0, 'attacker still gets zero Stripe portal sessions');
    // Positive control: verified owner succeeds on add-on and keeps sole access to cancel portal
    const ownerAddon = await addPackToSubscription({ sku: 'appsec-cloud', account: 'alice', customerEmail: 'alice@victim.test', sql: appSql, stripeRequest: stripe, catalog: openCatalog, env: {}, log: { error() {} } });
    assert.equal(ownerAddon.status, 200, JSON.stringify(ownerAddon.body));
    const ownerPortal = await C.openCancelPortal(appSql, 'alice@victim.test', stripe, 'https://gatetest.test');
    assert.equal(ownerPortal.state, 'portal');
    assert.equal(ownerPortal.portals.length, 1);
  });
});
