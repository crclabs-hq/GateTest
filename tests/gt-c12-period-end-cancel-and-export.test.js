'use strict';
/**
 * GT-C.12 control-pair verification:
 *   1. Billing-portal config validator (verifyPortalCancelConfig): PASSED on at_period_end,
 *      BLOCKED on mode==='immediately'/disabled/missing default, NOT_CHECKED on missing input.
 *   2. Period-end state evaluator (evaluatePeriodEndState): classic & 2025-03-31.basil shapes.
 *   3. POST /api/account/cancel route: CSRF (403), signed-out (401), unverified (403), verified (200).
 *   4. Real PostgreSQL 16 (NOBYPASSRLS + migrations 0001..0028 + real handleBillingEvent):
 *      - Full data export (JSON, SARIF 2.1.0, PDF): 100% tenant A, 0% tenant B, empty honest.
 *      - Period-end cancellation across continuous, mcp, no-slop-gate, and paid packs:
 *        cancel_at_period_end keeps entitlements active; deleted revokes all 4 stores while
 *        preserving one-time packs, tenant B, and rejecting stale active replays.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { startLocalPg } = require('./helpers/pg-local');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');
const { createSql, closePools } = require('../website/app/lib/db-driver');
const { withTenantTransaction } = require('../website/app/lib/tenant-rls');
const X = require('../src/core/export-account');
const { validateSarif210 } = require('../src/core/sarif-validator');
const cancelCore = require('../website/app/api/account/cancel/cancel-core');
const policy = require('../website/app/lib/account-cancel-policy');
const billingEvents = require('../website/app/lib/stripe-webhook-events');
const ledger = require('../website/app/lib/stripe-event-ledger');
const continuousStore = require('../website/app/lib/continuous-subscription-store');
const mcpStore = require('../website/app/lib/mcp-subscription-store');
const noSlopStore = require('../website/app/lib/no-slop-gate-store');
const packStore = require('../website/app/lib/account-entitlements-store');
const packFulfil = require('../website/app/lib/account-entitlements-fulfilment');
const packCatalog = require('../website/app/lib/product-catalog.ts');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'website', 'migrations', 'schema');
const PG_ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };
const TENANT_A = 'alpha-owner@acme.test';
const TENANT_B = 'beta-owner@other.test';
const EMPTY_TENANT = 'empty-owner@acme.test';

function assertValidPdf(buf) {
  assert.ok(Buffer.isBuffer(buf), 'PDF output must be a Buffer');
  const text = buf.toString('latin1');
  assert.ok(text.startsWith('%PDF-1.4\n') && text.trimEnd().endsWith('%%EOF'));
  const m = /startxref\n(\d+)\n%%EOF/.exec(text);
  assert.ok(m, 'missing startxref offset');
  const start = Number(m[1]);
  assert.ok(text.slice(start).startsWith('xref\n'));
  const rows = text.slice(start).split('\n').slice(2).filter((l) => /^\d{10} 00000 n $/.test(l));
  assert.ok(rows.length >= 5);
  rows.forEach((r, i) => assert.ok(text.slice(Number(r.slice(0, 10))).startsWith(`${i + 1} 0 obj`), `xref ${i + 1}`));
  return text;
}

describe('GT-C.12: portal configuration validator control pair (verifyPortalCancelConfig)', () => {
  const sandboxDefault = {
    object: 'list',
    data: [{ id: 'bpc_1UbDzD1UF3rSKNpd9eQccZ0J', is_default: true, active: true, features: { subscription_cancel: { enabled: true, mode: 'at_period_end', proration_behavior: 'none' } } }],
  };

  it('positive control: active default config with mode === at_period_end passes', () => {
    const res = policy.verifyPortalCancelConfig(sandboxDefault);
    assert.deepEqual(res, { state: 'PASSED', ok: true, reason: 'at_period_end_enforced', configId: 'bpc_1UbDzD1UF3rSKNpd9eQccZ0J', mode: 'at_period_end', prorationBehavior: 'none' });
  });

  it('negative control: mode === immediately is BLOCKED', () => {
    const res = policy.verifyPortalCancelConfig({
      data: [{ id: 'bpc_bad_immediate', is_default: true, active: true, features: { subscription_cancel: { enabled: true, mode: 'immediately', proration_behavior: 'none' } } }],
    });
    assert.equal(res.state, 'BLOCKED');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'cancel_mode_not_at_period_end');
    assert.equal(res.mode, 'immediately');
  });

  it('negative controls: disabled cancel, missing active default, and missing input fail closed', () => {
    const disabled = policy.verifyPortalCancelConfig([{ id: 'bpc_dis', is_default: true, active: true, features: { subscription_cancel: { enabled: false, mode: 'at_period_end' } } }]);
    assert.equal(disabled.state, 'BLOCKED');
    assert.equal(disabled.reason, 'subscription_cancel_disabled');

    const inactive = policy.verifyPortalCancelConfig([{ id: 'bpc_off', is_default: true, active: false, features: { subscription_cancel: { enabled: true, mode: 'at_period_end' } } }]);
    assert.equal(inactive.state, 'BLOCKED');
    assert.equal(inactive.reason, 'no_active_default_configuration');

    for (const omittedActive of [
      { id: 'bpc_omit', is_default: true, features: { subscription_cancel: { enabled: true, mode: 'at_period_end' } } },
      { id: 'bpc_undef', is_default: true, active: undefined, features: { subscription_cancel: { enabled: true, mode: 'at_period_end' } } },
      { id: 'bpc_null', is_default: true, active: null, features: { subscription_cancel: { enabled: true, mode: 'at_period_end' } } },
    ]) {
      const r = policy.verifyPortalCancelConfig([omittedActive]);
      assert.equal(r.state, 'BLOCKED');
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'no_active_default_configuration');
    }

    const nonDef = policy.verifyPortalCancelConfig([{ id: 'bpc_nd', is_default: false, active: true, features: { subscription_cancel: { enabled: true, mode: 'at_period_end' } } }]);
    assert.equal(nonDef.state, 'BLOCKED');
    assert.equal(nonDef.reason, 'no_active_default_configuration');

    for (const missing of [null, undefined, {}, 'invalid']) {
      const nc = policy.verifyPortalCancelConfig(missing);
      assert.equal(nc.state, 'NOT_CHECKED');
      assert.equal(nc.ok, false);
      assert.equal(nc.reason, 'missing_configurations');
    }
  });
});

describe('GT-C.12: period-end status evaluator control pair (evaluatePeriodEndState)', () => {
  it('cancel_at_period_end: true stays entitled through period end for classic and 2025-03-31.basil shapes', () => {
    const classic = policy.evaluatePeriodEndState({ status: 'active', cancel_at_period_end: true, current_period_end: Math.floor(Date.parse('2027-01-31T00:00:00Z') / 1000) });
    assert.equal(classic.entitled, true);
    assert.equal(classic.cancelAtPeriodEnd, true);
    assert.equal(classic.periodEndDate, '2027-01-31');
    assert.equal(classic.statusLabel, 'Cancels on 2027-01-31 (active until period end)');

    const basil = policy.evaluatePeriodEndState({
      status: 'active', cancel_at_period_end: true, current_period_end: undefined,
      items: { data: [{ id: 'si_1', current_period_end: Math.floor(Date.parse('2027-02-28T00:00:00Z') / 1000) }] },
    });
    assert.equal(basil.entitled, true);
    assert.equal(basil.cancelAtPeriodEnd, true);
    assert.equal(basil.periodEndDate, '2027-02-28');
    assert.equal(basil.statusLabel, 'Cancels on 2027-02-28 (active until period end)');
  });

  it('controls: active renewing, past_due, and canceled states report honestly', () => {
    const active = policy.evaluatePeriodEndState({ status: 'active', cancel_at_period_end: false, current_period_end: '2027-03-15T12:00:00Z' });
    assert.equal(active.entitled, true);
    assert.equal(active.cancelAtPeriodEnd, false);
    assert.equal(active.statusLabel, 'Active (current period ends 2027-03-15)');

    const pastDue = policy.evaluatePeriodEndState({ status: 'past_due' });
    assert.equal(pastDue.entitled, false);
    assert.equal(pastDue.statusLabel, 'Payment past due');

    const canceled = policy.evaluatePeriodEndState({ status: 'canceled', cancel_at_period_end: true });
    assert.equal(canceled.entitled, false);
    assert.equal(canceled.cancelAtPeriodEnd, false);
    assert.equal(canceled.statusLabel, 'Canceled');
  });
});

describe('GT-C.12: POST /api/account/cancel route auth, CSRF, and tenant refusal control pair', () => {
  function loadCancelRoute({ csrf = true, account, sql, stripe }) {
    const nextServer = { NextResponse: { json: (body, init = {}) => ({ status: init.status || 200, body, headers: init.headers || {} }) } };
    return loadTsRoute('app/api/account/cancel/route.ts', {
      'next/server': nextServer,
      '@/app/lib/password-auth-http': { csrfOk: () => csrf },
      '@/app/lib/db': { getDb: () => sql },
      '@/app/lib/verified-account': {
        sessionAccount: async () => account,
        emailNotVerified: () => nextServer.NextResponse.json({ error: 'Verify your e-mail address first', code: 'email_not_verified' }, { status: 403, headers: { 'cache-control': 'no-store' } }),
      },
      '@/app/lib/api-error': { publicError: (_err, code) => ({ error: code }) },
      '@/app/lib/site-url': { siteUrl: () => 'https://gatetest.test' },
      '@/app/lib/billing-portal': { defaultStripeRequest: stripe },
    });
  }

  it('refuses cross-origin (403), signed-out (401), and unverified email (403) before touching DB or Stripe', async () => {
    let touched = 0;
    const guard = () => { touched += 1; throw new Error('must not touch DB or Stripe'); };
    assert.equal((await loadCancelRoute({ csrf: false, account: { state: 'verified', email: TENANT_A }, sql: guard, stripe: guard }).POST({})).status, 403);
    assert.equal((await loadCancelRoute({ csrf: true, account: { state: 'signed_out' }, sql: guard, stripe: guard }).POST({})).status, 401);
    const unv = await loadCancelRoute({ csrf: true, account: { state: 'unverified', login: 'alice' }, sql: guard, stripe: guard }).POST({});
    assert.equal(unv.status, 403);
    assert.equal(unv.body.code, 'email_not_verified');
    assert.equal(touched, 0);
  });

  it('positive control: verified session opens billing portal for its own customer only with no-store header', async () => {
    const rows = {
      continuous_subscriptions: [
        { customer_email: TENANT_A, stripe_customer_id: 'cus_ROUTEA1234', status: 'active' },
        { customer_email: TENANT_B, stripe_customer_id: 'cus_ROUTEB9999', status: 'active' },
      ],
      mcp_subscriptions: [], account_entitlements: [],
    };
    const fakeSql = () => { throw new Error('use transaction'); };
    fakeSql.transaction = async (fn) => fn((strings, ...values) => {
      const q = strings.join('?').replace(/\s+/g, ' ');
      if (/set_config/.test(q)) return [];
      const table = /FROM (\w+)/.exec(q)[1];
      return (rows[table] || []).filter((r) => r.customer_email === values[0] && r.status === 'active');
    });
    const stripeCalls = [];
    const stripe = async (method, p, body) => { stripeCalls.push({ method, p, customer: new URLSearchParams(body).get('customer') }); return { url: 'https://billing.stripe.test/session/a' }; };
    const res = await loadCancelRoute({ csrf: true, account: { state: 'verified', email: TENANT_A }, sql: fakeSql, stripe }).POST({});
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.state, 'portal');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.deepEqual(stripeCalls, [{ method: 'POST', p: '/v1/billing_portal/sessions', customer: 'cus_ROUTEA1234' }]);
  });
});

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

const makeScanResults = (file, extraRule) => JSON.stringify({
  modules: [
    { name: 'secrets', checks: [{ name: 'hardcoded-token', passed: false, severity: 'error', details: { message: `leaked token in ${file}`, file, line: 12 } }, { name: 'clean-check', passed: true }] },
    ...(extraRule ? [{ name: 'security', checks: [{ name: extraRule, passed: false, severity: 'warning', details: { message: `${extraRule} in ${file}`, file, line: 27 } }] }] : []),
  ],
});

pgSuite('GT-C.12: real PostgreSQL 16 export & period-end cancellation lifecycle', () => {
  const DB_NAME = 'gt_c12_cancel_export';
  const roleUrl = (role) => pg.urlFor(DB_NAME).replace('//gt@', `//${role}@`);
  let migratorSql; let appSql; let mcpKeyA; let mcpKeyB; let noSlopKeyA; let noSlopKeyB;
  const SUB_A = 'sub_gt_c12_tenant_a';
  const SUB_B = 'sub_gt_c12_tenant_b';
  const PERIOD_END_ISO = '2027-01-31T00:00:00.000Z';
  const PERIOD_END_UNIX = Math.floor(Date.parse(PERIOD_END_ISO) / 1000);

  before(async () => {
    const setup = await pg.runScript(`
      CREATE ROLE gatetest_migrator_c12 LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      CREATE ROLE gatetest_app_c12 LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
      ALTER ROLE gatetest_app_c12 SET app.rls_enforce = 'strict';
      CREATE DATABASE ${DB_NAME} OWNER gatetest_migrator_c12;
    `);
    assert.equal(setup.code, 0, setup.err);
    const harden = await pg.runScript(`
      REVOKE CREATE ON SCHEMA public FROM PUBLIC; ALTER SCHEMA public OWNER TO gatetest_migrator_c12;
      GRANT USAGE, CREATE ON SCHEMA public TO gatetest_migrator_c12; GRANT CONNECT ON DATABASE ${DB_NAME} TO gatetest_app_c12;
      GRANT USAGE ON SCHEMA public TO gatetest_app_c12; REVOKE CREATE ON SCHEMA public FROM gatetest_app_c12;
    `, ['-d', DB_NAME]);
    assert.equal(harden.code, 0, harden.err);

    const migratorAdapter = fromUrl(roleUrl('gatetest_migrator_c12'), PG_ENV);
    assert.equal((await runMigrations(migratorAdapter, MIGRATIONS_DIR)).status, 'applied');
    gate.useAdapterForTests(migratorAdapter);
    const grant = await pg.runScript(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO gatetest_app_c12;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gatetest_app_c12;
    `, ['-d', DB_NAME, '-U', 'gatetest_migrator_c12']);
    assert.equal(grant.code, 0, grant.err);

    migratorSql = createSql(roleUrl('gatetest_migrator_c12'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '2' });
    appSql = createSql(roleUrl('gatetest_app_c12'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '1' });

    await migratorSql`INSERT INTO public.customers (id, email, github_login) VALUES ('cust-c12-a', ${TENANT_A}, 'acme-alpha'), ('cust-c12-b', ${TENANT_B}, 'other-beta')`;
    await migratorSql`INSERT INTO public.scans (id, session_id, customer_email, repo_url, tier, status, score, results) VALUES
      ('c12-scan-a1', 'c12-sess-a1', ${TENANT_A}, 'https://github.com/acme-alpha/api', 'full', 'completed', 88, ${makeScanResults('src/a-one.js', 'sql-injection')}::jsonb),
      ('c12-scan-a2', 'c12-sess-a2', ${TENANT_A}, 'https://github.com/acme-alpha/web', 'full', 'completed', 91, ${makeScanResults('src/a-two.js', null)}::jsonb),
      ('c12-scan-b1', 'c12-sess-b1', ${TENANT_B}, 'https://github.com/other-beta/vault', 'full', 'completed', 79, ${makeScanResults('src/SECRET-TENANT-B.js', 'xss-sink')}::jsonb)`;

    await continuousStore.upsertSubscription(migratorSql, { stripeSubscriptionId: SUB_A, stripeCustomerId: 'cus_C12ALPHA111', repoUrl: 'https://github.com/acme-alpha/api', status: 'active', currentPeriodEnd: PERIOD_END_ISO, customerEmail: TENANT_A });
    await continuousStore.upsertSubscription(migratorSql, { stripeSubscriptionId: SUB_B, stripeCustomerId: 'cus_C12BETA2222', repoUrl: 'https://github.com/other-beta/vault', status: 'active', currentPeriodEnd: PERIOD_END_ISO, customerEmail: TENANT_B });
    mcpKeyA = mcpStore.generateApiKey(); mcpKeyB = mcpStore.generateApiKey();
    await mcpStore.upsertMcpSubscription(migratorSql, { stripeSubscriptionId: SUB_A, stripeCustomerId: 'cus_C12ALPHA111', apiKey: mcpKeyA, status: 'active', customerEmail: TENANT_A });
    await mcpStore.upsertMcpSubscription(migratorSql, { stripeSubscriptionId: SUB_B, stripeCustomerId: 'cus_C12BETA2222', apiKey: mcpKeyB, status: 'active', customerEmail: TENANT_B });
    noSlopKeyA = noSlopStore.generateApiKey(); noSlopKeyB = noSlopStore.generateApiKey();
    await noSlopStore.upsertSubscription(migratorSql, { stripeSubscriptionId: SUB_A, stripeCustomerId: 'cus_C12ALPHA111', ownerScope: 'github.com/acme-alpha', email: TENANT_A, apiKey: noSlopKeyA, status: 'active' });
    await noSlopStore.upsertSubscription(migratorSql, { stripeSubscriptionId: SUB_B, stripeCustomerId: 'cus_C12BETA2222', ownerScope: 'github.com/other-beta', email: TENANT_B, apiKey: noSlopKeyB, status: 'active' });

    // Seed complimentary / non-Stripe / already-cancelled rows for Tenant A: must NEVER appear in loadAccountCancelStatus
    await mcpStore.upsertMcpSubscription(migratorSql, { stripeSubscriptionId: 'sub_c12_mcp_comp', stripeCustomerId: 'complimentary:mcp1', apiKey: mcpStore.generateApiKey(), status: 'active', customerEmail: TENANT_A });
    await noSlopStore.upsertSubscription(migratorSql, { stripeSubscriptionId: 'complimentary:ns1', stripeCustomerId: null, ownerScope: 'github.com/acme-alpha-comp', email: TENANT_A, apiKey: noSlopStore.generateApiKey(), status: 'active' });
    await noSlopStore.upsertSubscription(migratorSql, { stripeSubscriptionId: 'sub_c12_ns_cancelled_ts', stripeCustomerId: 'cus_C12ALPHA111', ownerScope: 'github.com/acme-alpha-old', email: TENANT_A, apiKey: noSlopStore.generateApiKey(), status: 'active' });
    await migratorSql`UPDATE no_slop_gate_subscriptions SET cancelled_at = NOW() WHERE stripe_subscription_id = 'sub_c12_ns_cancelled_ts'`;

    const seedPack = async (session) => assert.equal((await packFulfil.fulfilPackCheckout({ session, sql: migratorSql, env: {}, catalog: packCatalog, log: { error() {} } })).status, 200);
    await seedPack({ id: 'cs_c12_pack_sub_a', subscription: SUB_A, customer: 'cus_C12ALPHA111', customer_email: TENANT_A, metadata: { product: 'pack', sku: 'agency-wp', account: 'acme-alpha' } });
    await seedPack({ id: 'cs_c12_pack_onetime_a', subscription: null, customer: 'cus_C12ALPHA111', customer_email: TENANT_A, metadata: { product: 'pack', sku: 'tech-dd-license', account: 'acme-alpha' } });
    await seedPack({ id: 'cs_c12_pack_sub_b', subscription: SUB_B, customer: 'cus_C12BETA2222', customer_email: TENANT_B, metadata: { product: 'pack', sku: 'agency-wp', account: 'other-beta' } });
  });

  after(async () => { gate.useAdapterForTests(null); await closePools(); pg.stop(); });

  it('export control pair: JSON, SARIF 2.1.0, and PDF carry 100% of tenant A findings and 0% of tenant B; empty account is honest', async () => {
    const aJson = await X.planExport({ state: 'verified', email: TENANT_A }, 'json', appSql, { withTenantTransaction });
    assert.equal(aJson.status, 200);
    assert.deepEqual(aJson.body.scans.map((s) => s.id).sort(), ['c12-scan-a1', 'c12-scan-a2']);
    assert.equal(aJson.body.counts.findings, 3);
    const aText = JSON.stringify(aJson.body);
    assert.ok(aText.includes('src/a-one.js') && aText.includes('src/a-two.js') && aText.includes('sql-injection'));
    for (const leak of ['SECRET-TENANT-B', 'c12-scan-b1', SUB_B, TENANT_B, 'xss-sink']) assert.ok(!aText.includes(leak), `leaked ${leak}`);

    const aSarif = await X.planExport({ state: 'verified', email: TENANT_A }, 'sarif', appSql, { withTenantTransaction });
    assert.equal(aSarif.status, 200);
    assert.equal(aSarif.body.version, '2.1.0');
    assert.equal(aSarif.body.runs[0].results.length, 3);
    assert.equal(validateSarif210(aSarif.body).ok, true);
    assert.ok(!JSON.stringify(aSarif.body).includes('SECRET-TENANT-B'));

    const aPdf = await X.planExport({ state: 'verified', email: TENANT_A }, 'pdf', appSql, { withTenantTransaction });
    assert.equal(aPdf.status, 200);
    const pdfText = assertValidPdf(aPdf.body);
    assert.ok(pdfText.includes('leaked token in src/a-one.js') && pdfText.includes('leaked token in src/a-two.js') && !pdfText.includes('SECRET-TENANT-B'));

    const bJson = await X.planExport({ state: 'verified', email: TENANT_B }, 'json', appSql, { withTenantTransaction });
    assert.deepEqual(bJson.body.scans.map((s) => s.id), ['c12-scan-b1']);
    assert.equal(bJson.body.counts.findings, 2);
    assert.ok(!JSON.stringify(bJson.body).includes('a-one.js'));

    const emptyJson = await X.planExport({ state: 'verified', email: EMPTY_TENANT }, 'json', appSql, { withTenantTransaction });
    assert.deepEqual(emptyJson.body.counts, { scans: 0, findings: 0, subscriptions: 0 });
    const emptySarif = await X.planExport({ state: 'verified', email: EMPTY_TENANT }, 'sarif', appSql, { withTenantTransaction });
    assert.equal(validateSarif210(emptySarif.body).ok, true);
    assert.equal(emptySarif.body.runs[0].results.length, 0);
    assertValidPdf((await X.planExport({ state: 'verified', email: EMPTY_TENANT }, 'pdf', appSql, { withTenantTransaction })).body);
  });

  it('period-end cancel control pair: cancel_at_period_end keeps entitlements active; deleted revokes all 4 stores at period end while isolating one-time packs & tenant B', async () => {
    const quietLog = { warn() {}, error() {} };
    const scheduleCancel = {
      id: 'evt_c12_schedule_cancel', type: 'customer.subscription.updated', created: 1800001000,
      data: { object: { id: SUB_A, status: 'active', cancel_at_period_end: true, cancel_at: PERIOD_END_UNIX, items: { data: [{ id: 'si_c12_a', current_period_end: PERIOD_END_UNIX }] } } },
    };
    assert.equal((await billingEvents.handleBillingEvent(scheduleCancel, { ledger, sql: migratorSql, log: quietLog })).status, 200);

    // All 4 stores remain ACTIVE through period end (zero premature revocation)
    assert.ok(await continuousStore.findActiveByRepo(migratorSql, 'https://github.com/acme-alpha/api'));
    assert.equal((await mcpStore.findByApiKey(migratorSql, mcpKeyA)).status, 'active');
    assert.ok(await noSlopStore.findActiveByKey(migratorSql, noSlopKeyA));
    assert.ok(await noSlopStore.findActiveByOwner(migratorSql, 'github.com/acme-alpha'));
    const packsBefore = await packStore.listActivePacks(migratorSql, 'acme-alpha');
    assert.ok(packsBefore.includes('wordpress-agency') && packsBefore.includes('tech-dd-license'));

    const evaluated = policy.evaluatePeriodEndState(scheduleCancel.data.object);
    assert.equal(evaluated.entitled, true);
    assert.equal(evaluated.cancelAtPeriodEnd, true);
    assert.equal(evaluated.periodEndDate, '2027-01-31');
    assert.match(evaluated.statusLabel, /^Cancels on 2027-01-31/);

    const statusA = await policy.loadAccountCancelStatus(appSql, TENANT_A);
    assert.equal(statusA.state, 'ok');
    assert.deepEqual(statusA.items.map((i) => i.product).sort(), ['continuous', 'mcp', 'no-slop-gate', 'packs'], 'exactly 4 active Stripe-billed products; complimentary/cancelled/one-time excluded');
    assert.ok(statusA.items.some((i) => i.product === 'continuous' && i.periodEndDate === '2027-01-31' && i.entitled === true));
    assert.ok(statusA.items.some((i) => i.product === 'mcp' && i.entitled === true));
    assert.ok(statusA.items.some((i) => i.product === 'no-slop-gate' && i.entitled === true));
    assert.ok(statusA.items.some((i) => i.product === 'packs' && i.entitled === true));

    const portalCalls = [];
    const portalRes = await cancelCore.openCancelPortal(appSql, TENANT_A, async (_m, _p, b) => { portalCalls.push(new URLSearchParams(b).get('customer')); return { url: 'https://billing.stripe.test/p/a' }; }, 'https://gatetest.test');
    assert.equal(portalRes.state, 'portal');
    assert.deepEqual(portalCalls, ['cus_C12ALPHA111']);

    // Period ends -> customer.subscription.deleted revokes all 4 subscription stores
    const deleted = { id: 'evt_c12_period_ended', type: 'customer.subscription.deleted', created: 1800002000, data: { object: { id: SUB_A, status: 'canceled' } } };
    assert.equal((await billingEvents.handleBillingEvent(deleted, { ledger, sql: migratorSql, log: quietLog })).status, 200);
    assert.equal(await continuousStore.findActiveByRepo(migratorSql, 'https://github.com/acme-alpha/api'), null);
    assert.equal((await mcpStore.findByApiKey(migratorSql, mcpKeyA)).status, 'canceled');
    assert.equal(await noSlopStore.findActiveByKey(migratorSql, noSlopKeyA), null);
    assert.equal(await noSlopStore.findActiveByOwner(migratorSql, 'github.com/acme-alpha'), null);
    const packsAfter = await packStore.listActivePacks(migratorSql, 'acme-alpha');
    assert.ok(!packsAfter.includes('wordpress-agency') && packsAfter.includes('tech-dd-license'));

    // Post-deleted: Tenant A cancel status is cleanly empty (complimentary & one-time rows excluded); Tenant B retains all 4 active Stripe-billed products
    const statusAAfter = await policy.loadAccountCancelStatus(appSql, TENANT_A);
    assert.deepEqual(statusAAfter, { state: 'ok', items: [] });
    const statusBAfter = await policy.loadAccountCancelStatus(appSql, TENANT_B);
    assert.equal(statusBAfter.state, 'ok');
    assert.deepEqual(statusBAfter.items.map((i) => i.product).sort(), ['continuous', 'mcp', 'no-slop-gate', 'packs']);

    // Negative controls: Tenant B untouched; stale active replay ignored; DB outages on sub-queries report state:'error'
    assert.ok(await continuousStore.findActiveByRepo(migratorSql, 'https://github.com/other-beta/vault'));
    assert.equal((await mcpStore.findByApiKey(migratorSql, mcpKeyB)).status, 'active');
    assert.ok(await noSlopStore.findActiveByKey(migratorSql, noSlopKeyB));
    assert.ok((await packStore.listActivePacks(migratorSql, 'other-beta')).includes('wordpress-agency'));

    const stale = await billingEvents.handleBillingEvent({ id: 'evt_c12_stale', type: 'customer.subscription.updated', created: 1800001500, data: { object: { id: SUB_A, status: 'active' } } }, { ledger, sql: migratorSql, log: quietLog });
    assert.equal(stale.body.note, 'stale_lifecycle_event');
    assert.equal(await continuousStore.findActiveByRepo(migratorSql, 'https://github.com/acme-alpha/api'), null);

    const brokenSql = Object.assign(() => { throw new Error('db outage'); }, { transaction: async () => { throw new Error('db outage'); } });
    assert.deepEqual(await policy.loadAccountCancelStatus(brokenSql, TENANT_A), { state: 'error', items: [] });

    // Sub-query outage control pair: real DB errors on no_slop_gate_subscriptions or account_entitlements return state:'error'; 42P01/42703 degrade cleanly
    const fakeSubErrSql = (failingTable, errCode) => Object.assign(() => { throw new Error('use tx'); }, {
      transaction: async (fn) => fn((strings) => {
        const q = strings.join('?').replace(/\s+/g, ' ');
        if (/set_config/.test(q)) return [];
        const tbl = /FROM (\w+)/.exec(q)[1];
        if (tbl === failingTable) throw Object.assign(new Error(`err ${errCode}`), { code: errCode });
        return tbl === 'continuous_subscriptions' ? [{ stripe_customer_id: 'cus_C12ALPHA111', status: 'active', current_period_end: PERIOD_END_ISO }] : [];
      }),
    });
    for (const tbl of ['no_slop_gate_subscriptions', 'account_entitlements']) {
      for (const outage of ['57P01', 'ECONNRESET', 'schema_not_checked']) {
        assert.deepEqual(await policy.loadAccountCancelStatus(fakeSubErrSql(tbl, outage), TENANT_A), { state: 'error', items: [] }, `${tbl} ${outage} must fail closed`);
      }
      for (const missing of ['42P01', '42703']) {
        const degraded = await policy.loadAccountCancelStatus(fakeSubErrSql(tbl, missing), TENANT_A);
        assert.equal(degraded.state, 'ok', `${tbl} ${missing} degrades cleanly`);
        assert.deepEqual(degraded.items.map((i) => i.product), ['continuous']);
      }
    }
  });
});
