'use strict';

/**
 * Control-pair regression tests for the 4 P0/P1 production onboarding, billing,
 * post-purchase success, and preflight honesty fixes:
 *   1. Anonymous account-tier checkout 401 dead-end & schemeless repo URL / error recovery
 *   2. /billing portal lookup including account_entitlements (org plans & pack suites)
 *   3. /checkout/success verification & UI for one-time packs, bundles, carts, and account tiers
 *   4. scripts/marketplace-preflight.js three-state honesty on redacted /api/status
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const Portal = require('../website/app/lib/billing-portal');
const verifyCore = require('../website/app/checkout/success/verify-core');
const { checkEnvStatus } = require('../scripts/marketplace-preflight');
const { parseHostedRepoUrl } = require('../website/app/lib/repo-url');
const coreEntitlements = require('../src/core/account-entitlements');
const schemaLedger = require('./helpers/schema-ledger');
const { startLocalPg } = require('./helpers/pg-local');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');

const SID = 'cs_test_a1B2c3D4e5F6g7H8';

function fakeSql(results = [], failAt = new Map()) {
  const queries = [];
  let idx = 0;
  const sql = (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    queries.push({ text, values });
    if (/^(CREATE TABLE|CREATE INDEX|ALTER TABLE)/i.test(text)) return Promise.resolve([]);
    const cur = idx++;
    if (failAt.has(cur)) return Promise.reject(failAt.get(cur));
    return Promise.resolve(cur < results.length ? results[cur] : []);
  };
  sql.queries = queries;
  return sql;
}

describe('P0 #1: ConsentClickwrap + /checkout anonymous 401 handling & repo URL recovery', () => {
  const clickwrapSrc = fs.readFileSync(path.join(ROOT, 'website/app/components/checkout/ConsentClickwrap.tsx'), 'utf8');
  const checkoutSrc = fs.readFileSync(path.join(ROOT, 'website/app/checkout/page.tsx'), 'utf8');

  it('ConsentClickwrap handles 401 / sign_in_required with a direct /login?next=... Link instead of generic failure', () => {
    assert.match(clickwrapSrc, /res\.status === 401 \|\| data\.code === "sign_in_required"/);
    assert.match(clickwrapSrc, /\/login\?next=\$\{encodeURIComponent\(/);
    assert.match(clickwrapSrc, /<Link href=\{signInHref\}/);
    assert.match(clickwrapSrc, /Sign in to your GateTest account before continuing to payment\./);
    // Negative control: never renders raw server error text inside the alert
    assert.doesNotMatch(clickwrapSrc, /setError\(data\.error/);
  });

  it('/checkout proactively checks /api/auth/me?optional=1 for account tiers and offers a sign-in gate', () => {
    assert.match(checkoutSrc, /TIERS\[t\]\.target === "account"/);
    assert.match(checkoutSrc, /fetch\("\/api\/auth\/me\?optional=1"/);
    assert.match(checkoutSrc, /phase === "sign_in"/);
    assert.match(checkoutSrc, /<Link href=\{signInHref\}/);
    assert.match(checkoutSrc, /res\.status === 401 \|\| data\.code === "sign_in_required"/);
  });

  it('/checkout allows schemeless repo URLs (type="text" + inputMode="url") and repo editing from error state', () => {
    assert.doesNotMatch(checkoutSrc, /type="url"/, 'native type="url" rejects valid schemeless github.com/owner/repo');
    assert.match(checkoutSrc, /type="text"[\s\S]*?inputMode="url"/);
    assert.match(checkoutSrc, /onClick=\{\(\) => setPhase\("form"\)\}/);
    assert.match(checkoutSrc, /Edit repository URL/);
    // Positive & negative control on the real server parser
    assert.deepEqual(parseHostedRepoUrl('github.com/acme/app'), { host: 'github', owner: 'acme', repo: 'app' });
    assert.equal(parseHostedRepoUrl('not a repo'), null);
  });
});

describe('P0 #2: /billing portal finds org-plan and pack-suite subscribers in account_entitlements', () => {
  beforeEach(() => schemaLedger.at(28));
  afterEach(() => schemaLedger.reset());

  it('positive control: returns stripe_customer_id from account_entitlements (active and revoked) with lowercased email', async () => {
    const sql = fakeSql([
      [],
      [],
      [],
      [
        { stripe_customer_id: 'cus_org_starter_1', status: 'active' },
        { stripe_customer_id: 'cus_pack_suite_2', status: 'revoked' },
      ],
    ]);
    const found = await Portal.findStripeCustomersByEmail(sql, 'Buyer@OrgPlan.Example');
    assert.deepEqual(found, [
      { customerId: 'cus_org_starter_1', source: 'account-entitlements', status: 'active' },
      { customerId: 'cus_pack_suite_2', source: 'account-entitlements', status: 'revoked' },
    ]);
    const entQ = sql.queries.find((q) => q.text.includes('FROM account_entitlements'));
    assert.ok(entQ, 'must query account_entitlements');
    assert.match(entQ.text, /LOWER\(customer_email\)/);
    assert.ok(entQ.values.includes('buyer@orgplan.example'));
  });

  it('control: deduplicates customer ids across all 4 stores and ignores null/missing rows safely', async () => {
    const sql = fakeSql([
      [{ stripe_customer_id: 'cus_shared', status: 'active' }],
      [{ stripe_customer_id: 'cus_mcp', status: 'active' }],
      [],
      [
        { stripe_customer_id: 'cus_shared', status: 'active' },
        { stripe_customer_id: null, status: 'active' },
        { stripe_customer_id: 'cus_ent_only', status: 'active' },
      ],
    ]);
    const found = await Portal.findStripeCustomersByEmail(sql, 'dup@example.com');
    assert.deepEqual(found.map((c) => c.customerId), ['cus_shared', 'cus_mcp', 'cus_ent_only']);
    assert.deepEqual(found.map((c) => c.source), ['continuous', 'mcp', 'account-entitlements']);
  });

  it('negative control: missing account_entitlements table (42P01) does not break lookup of the other stores', async () => {
    const missingTable = Object.assign(new Error('relation "account_entitlements" does not exist'), { code: '42P01' });
    const sql = fakeSql([[{ stripe_customer_id: 'cus_cont', status: 'active' }], [], []], new Map([[3, missingTable]]));
    const found = await Portal.findStripeCustomersByEmail(sql, 'old@example.com');
    assert.deepEqual(found, [{ customerId: 'cus_cont', source: 'continuous', status: 'active' }]);
  });

  it('real PostgreSQL 16 round-trip: granted org plan and pack suite are found by email; stranger gets []', async (t) => {
    const pg = startLocalPg();
    if (!pg.available) { t.skip(`NOT CHECKED: ${pg.reason}`); return; }
    try {
      const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
      assert.equal((await runMigrations(adapter, path.join(ROOT, 'website/migrations/schema'))).status, 'applied');
      gate.useAdapterForTests(adapter);
      await coreEntitlements.grantEntitlement(pg.sql, {
        accountScope: 'billing-org',
        packId: 'org-plan-starter',
        sourceSku: 'starter',
        stripeSessionId: 'cs_pg_org_1',
        stripeSubscriptionId: 'sub_pg_org_1',
        stripeCustomerId: 'cus_pg_org_1',
        customerEmail: 'Founder@BillingOrg.Test',
        licence: { kind: 'org-plan', planId: 'starter', committerCap: 10 },
      });
      await coreEntitlements.grantEntitlement(pg.sql, {
        accountScope: 'billing-org',
        packId: 'wordpress-agency',
        sourceSku: 'agency-wp',
        stripeSessionId: 'cs_pg_pack_1',
        stripeSubscriptionId: 'sub_pg_pack_1',
        stripeCustomerId: 'cus_pg_pack_1',
        customerEmail: 'Founder@BillingOrg.Test',
        licence: null,
      });
      const found = await Portal.findStripeCustomersByEmail(pg.sql, 'founder@billingorg.test');
      assert.deepEqual(found.map((c) => c.customerId).sort(), ['cus_pg_org_1', 'cus_pg_pack_1']);
      assert.deepEqual(await Portal.findStripeCustomersByEmail(pg.sql, 'nobody@billingorg.test'), []);
    } finally {
      gate.useAdapterForTests(null);
      pg.stop();
    }
  });
});

describe('P0 #3: /checkout/success verify-core and UI distinguish account/pack/cart purchases from repo scans', () => {
  const verify = (session) => verifyCore.verifyCheckoutSession({
    sessionId: SID,
    stripeSecretKey: 'sk_test_fake',
    fetchStripeSession: async () => session,
  });

  it('recognizes all 6 account/org/pack tiers in KNOWN_TIERS and marks them as entitlements', async () => {
    for (const tier of ['starter', 'growth', 'scale', 'agency_wp', 'appsec_cloud', 'sovereign_compliance']) {
      assert.ok(verifyCore.KNOWN_TIERS.has(tier), `${tier} must be in KNOWN_TIERS`);
      const out = await verify({
        object: 'checkout.session',
        status: 'complete',
        payment_status: 'paid',
        mode: 'subscription',
        metadata: { product: tier.includes('_') ? 'pack' : 'org_plan', tier, account: 'secret-acct' },
        customer_email: 'buyer@secret.test',
      });
      assert.equal(out.state, 'paid');
      assert.equal(out.mode, 'subscription');
      assert.equal(out.tier, tier);
      assert.equal(out.entitlement, true);
      assert.doesNotMatch(JSON.stringify(out), /secret-acct|buyer@secret\.test/, 'never leak account or email');
    }
  });

  it('positive controls: one-time M&A pack/bundle and one-time cart return entitlement metadata (never bare repo-scan handoff)', async () => {
    const packOut = await verify({
      object: 'checkout.session',
      status: 'complete',
      payment_status: 'paid',
      mode: 'payment',
      metadata: { product: 'pack', sku: 'ma-bundle', account: 'acme' },
    });
    assert.deepEqual(packOut, { state: 'paid', mode: 'payment', tier: undefined, product: 'pack', entitlement: true, kind: 'pack' });

    const cartOut = await verify({
      object: 'checkout.session',
      status: 'complete',
      payment_status: 'paid',
      mode: 'payment',
      metadata: { product: 'pack', skus: 'quick,full', account: 'acme' },
    });
    assert.deepEqual(cartOut, { state: 'paid', mode: 'payment', tier: undefined, product: 'pack', entitlement: true, kind: 'cart' });
  });

  it('negative control: classic one-time repo scan returns only { state, mode, tier } with no entitlement flag', async () => {
    const scanOut = await verify({
      object: 'checkout.session',
      status: 'complete',
      payment_status: 'paid',
      mode: 'payment',
      metadata: { tier: 'quick', repo_url: 'https://github.com/acme/app' },
    });
    assert.deepEqual(scanOut, { state: 'paid', mode: 'payment', tier: 'quick' });
  });

  it('checkout/success page routes entitlements to /account and /dashboard and refuses empty-repo /scan/status redirect', () => {
    const pageSrc = fs.readFileSync(path.join(ROOT, 'website/app/checkout/success/page.tsx'), 'utf8');
    assert.match(pageSrc, /state\.kind === "entitlement"/);
    assert.match(pageSrc, /href="\/account"/);
    assert.match(pageSrc, /href="\/dashboard"/);
    assert.match(pageSrc, /if \(!data \|\| !data\.repoUrl\)/, 'must guard handoff against empty repoUrl');
    assert.doesNotMatch(pageSrc, /data\.repoUrl \|\| ""/, 'must never construct /scan/status?repo_url=&tier=quick');
  });
});

describe('P1 #4: scripts/marketplace-preflight.js three-state honesty on /api/status', () => {
  async function withStatusStub(handler, fn) {
    const server = http.createServer(handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const fetchPage = async (url, headers = {}) => {
        const res = await fetch(url, { headers });
        return { status: res.status, body: await res.text() };
      };
      return await fn({ base, fetchPage });
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  it('redacted public /api/status (omitting missing_required/missing_important) emits NOT CHECKED, NEVER false-green OK', async () => {
    await withStatusStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, alive: true, ready: true, healthy: true, version: '1.0.0', commit: 'abc' }));
    }, async ({ base, fetchPage }) => {
      const out = [];
      await checkEnvStatus({ base, fetchPage, emit: (level, name, detail) => out.push({ level, name, detail }) });
      assert.equal(out.filter((r) => r.level === 'OK').length, 0, `must never emit OK on redacted response: ${JSON.stringify(out)}`);
      const nc = out.filter((r) => r.level === 'NOT CHECKED');
      assert.equal(nc.length, 2);
      assert.ok(nc.some((r) => /CRON_SECRET/.test(r.name)));
      assert.ok(nc.some((r) => /RESEND_API_KEY/.test(r.name)));
      assert.ok(nc.every((r) => /CRON_SECRET/.test(r.detail || '')), 'must tell operator to pass CRON_SECRET');
    });
  });

  it('redacted /api/status with HTTP 503 ready=false emits NOT CHECKED for env keys + BLOCKER for ready=false (never OK)', async () => {
    await withStatusStub((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, alive: true, ready: false, healthy: false }));
    }, async ({ base, fetchPage }) => {
      const out = [];
      await checkEnvStatus({ base, fetchPage, emit: (level, name, detail) => out.push({ level, name, detail }) });
      assert.equal(out.filter((r) => r.level === 'OK').length, 0);
      assert.equal(out.filter((r) => r.level === 'NOT CHECKED').length, 2);
      assert.ok(out.some((r) => r.level === 'BLOCKER' && /ready=false/.test(r.name)));
    });
  });

  it('positive control: authenticated /api/status with operator arrays sends Bearer CRON_SECRET and emits real OK / BLOCKER verdicts', async () => {
    const seenAuth = [];
    await withStatusStub((req, res) => {
      seenAuth.push(req.headers.authorization || '');
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.headers.authorization === 'Bearer test-cron-secret') {
        res.end(JSON.stringify({
          alive: true,
          ready: true,
          missing_required: [],
          missing_important: [{ name: 'RESEND_API_KEY', why: 'email' }],
          invalid_placeholders: [],
        }));
        return;
      }
      res.end(JSON.stringify({ ok: true, alive: true, ready: true }));
    }, async ({ base, fetchPage }) => {
      const out = [];
      await checkEnvStatus({
        base,
        fetchPage,
        cronSecret: 'test-cron-secret',
        emit: (level, name, detail) => out.push({ level, name, detail }),
      });
      assert.deepEqual(seenAuth, ['Bearer test-cron-secret']);
      assert.equal(out.filter((r) => r.level === 'NOT CHECKED').length, 0);
      assert.ok(out.some((r) => r.level === 'OK' && r.name === 'CRON_SECRET present'));
      assert.ok(out.some((r) => r.level === 'BLOCKER' && r.name === 'RESEND_API_KEY is not set in production'));
    });
  });
});
