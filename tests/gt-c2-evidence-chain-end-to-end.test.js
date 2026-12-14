'use strict';

/**
 * GT-C.2 — End-to-end real PostgreSQL 16 control-pair proof of the complete
 * checkout consent -> scan execution -> report delivery/download -> hash-chain
 * verification -> assessRefundClaim lifecycle.
 */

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
const { createSql, closePools } = require('../website/app/lib/db-driver');
const auditLog = require('../website/app/lib/audit-log-store');
const consentReceipt = require('../website/app/lib/consent-receipt');
const { EVIDENCE_ACTIONS, loadScanEvidence, assessRefundClaim } = require('../website/app/lib/refund-evidence-ledger');
const payloads = require('../src/core/scan-evidence-payloads');
const hooks = require('../website/app/lib/scan-evidence-hooks');
const { sendRepoDigest } = require('../website/app/lib/weekly-digest');

const TEST_HMAC = 'gt-c2-e2e-hmac-secret-32-chars-ok';
const SCHEMA_DIR = path.join(__dirname, '..', 'website', 'migrations', 'schema');
const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';
const EU_BUYER = 'hans@example.de';
const REPO = 'https://github.com/acme/widget';
const REPO_EU = 'https://github.com/berlin/shop';
const REPO_FAIL = 'https://github.com/acme/broken';

function fakeStripeHttps() {
  return {
    request(_opts, cb) {
      const req = {
        on() { return req; }, setTimeout() {}, destroy() {}, write() {},
        end() { const res = { on(ev, fn) { if (ev === 'data') fn(Buffer.from('{}')); if (ev === 'end') fn(); return res; } }; cb(res); },
      };
      return req;
    },
  };
}

function makeNextServerMock() {
  const mk = (body, init = {}) => ({ body, status: init.status || 200, headers: new Headers(init.headers || {}) });
  return { NextResponse: Object.assign(function NextResponse(body, init) { return mk(body, init); }, { json: mk }), NextRequest: class {} };
}

function loadConsentRouteWithSql(sql) {
  return loadTsRoute('app/api/checkout/consent/route.ts', {
    'next/server': makeNextServerMock(),
    '@/app/lib/checkout-tiers': { TIERS: { quick: { priceInCents: 2900 }, full: { priceInCents: 7900 } } },
    '@/app/lib/customer-session': { CUSTOMER_COOKIE_NAME: 'gatetest_customer' },
    '@/app/lib/db': { getDb: () => sql },
    '@/app/lib/sales-pause': { salesPaused: () => false, salesPausedBody: () => ({ error: 'paused' }) },
    '@/app/lib/password-auth-http': { csrfOk: () => true },
    '@/app/lib/verified-account': { accountFromToken: (tok) => (tok === 'tok-alice' ? { state: 'verified', email: ALICE, login: 'alice' } : { state: 'signed_out' }) },
  });
}

function loadScanExecutorWithSql(sql, { engineResult, loadError } = {}) {
  const httpsMock = fakeStripeHttps();
  return loadTsRoute('app/lib/scan-executor.ts', {
    https: { default: httpsMock, ...httpsMock }, './db': { getDb: () => sql },
    './paid-session': { decidePaidSession: (_a) => ({ ok: true, targetKey: (_a && _a.target && _a.target.repoUrl) || 'repo' }) },
    './paid-session-claims': { claim: async () => ({ state: 'won', attempts: 1 }), complete: async () => true, release: async () => true },
    './gluecron-client': { // retired-ok: compatibility filename imported by scan-executor.ts
      resolveRepoAuth: async () => ({ token: '', source: 'anonymous' }),
      loadRepoFiles: async () => { if (loadError) throw loadError; return { paths: ['index.js'], fileContents: [{ path: 'index.js', content: 'export const ok = 1;\n' }], truncated: false }; },
      isGitHostReadError: (e) => Boolean(e && e.isGitHostReadError),
      isRepoNotFound: (e) => Boolean(e && /not found/i.test(e.message || '')),
      withoutServerCredential: async (_h, _t, fn) => fn(),
    },
    './scan-modules': { TIERS: { quick: ['syntax'], full: ['syntax', 'secrets'] } },
    './scan-engine-dispatch': {
      CLI_ENGINE_TIERS: new Set(['full']),
      runEngineForTier: async () => engineResult || { modules: [{ name: 'syntax', status: 'passed', checks: 4, issues: 0, duration: 15 }], totalIssues: 0, engineUsed: 'cli', engineMeta: { gateStatus: 'PASSED' } },
    },
    './changed-lines': {}, './diff-scope': { planDiffScope: () => ({ scope: 'full', reason: 'not-eligible' }), BASE_SOURCES: {} },
    './pr-diff-scope-host': { resolveHostedPrCompare: async (a) => ({ baseRef: a.baseRef, prScopeMeta: null, prCompare: null }) },
    './scan-queue-store': { HOSTED_SCAN_BUDGET_MS: 30_000, HOSTED_LOAD_ALLOWANCE_MS: 10_000 },
    './hosted-budget': { hostedEngineBudget: ({ startTime, engineBudgetMs }) => ({ loadMs: 1, engineBudgetMs, engineDeadlineMs: startTime + engineBudgetMs }), getHostedScanBudgetMs: () => 30_000, normalizeExecutorTier: (t) => t },
    './usage-ledger': { recordUsageIfConfigured: async () => null, resolveAccountKey: () => 'acct-test', aiTotalsFromModules: () => ({ aiCalls: 0, tokensIn: 0, tokensOut: 0, usd: 0 }), countBlockingFindings: () => 0 },
  });
}

describe('GT-C.2 pure consent & SARIF builders (control pairs)', () => {
  it('buildConsentAcceptedEvent refuses incomplete consent and maps verified vs anonymous actors cleanly', () => {
    const valid = { termsAccepted: true, businessInTrade: 'business', immediateDeliveryWaiver: true, termsVersion: consentReceipt.CURRENT_TERMS_VERSION, repoUrl: REPO };
    for (const bad of [
      { ...valid, termsAccepted: false },
      { ...valid, immediateDeliveryWaiver: false },
      { ...valid, businessInTrade: 'other' },
    ]) {
      assert.equal(payloads.buildConsentAcceptedEvent({ receiptId: 'cr_1', tier: 'full', input: bad }), null);
    }
    const verifiedEv = payloads.buildConsentAcceptedEvent({
      receiptId: 'cr_1', tier: 'full', input: valid,
      account: { state: 'verified', email: ALICE, login: 'alice' },
      ip: '203.0.113.5', userAgent: 'GateTestClient/2.0', hmacSecret: TEST_HMAC,
    });
    assert.equal(verifiedEv.action, EVIDENCE_ACTIONS.CONSENT_ACCEPTED);
    assert.equal(verifiedEv.resourceType, 'consent_receipt');
    assert.equal(verifiedEv.resourceId, 'cr_1');
    assert.match(verifiedEv.actor, /^customer:[0-9a-f]{32}$/);
    assert.equal(verifiedEv.metadata.b2bInTrade, true);
    assert.equal(verifiedEv.metadata.immediateDeliveryConsent, true);
    assert.equal(verifiedEv.metadata.policyVersion, consentReceipt.CURRENT_TERMS_VERSION);

    const anonEv = payloads.buildConsentAcceptedEvent({
      receiptId: 'cr_2', tier: 'full', input: { ...valid, businessInTrade: 'consumer', jurisdiction: 'de' },
      account: { state: 'signed_out' }, hmacSecret: '',
    });
    assert.equal(anonEv.actor, 'anonymous:consent');
    assert.equal(anonEv.metadata.b2bInTrade, false);
    assert.equal(anonEv.metadata.jurisdiction, 'DE');
    assert.equal(anonEv.metadata.ip, undefined);
  });

  it('buildV1ScanSarif emits valid OASIS SARIF 2.1.0 with safe relative URIs', () => {
    const sarif = payloads.buildV1ScanSarif('scn_abc123', {
      url: REPO, suite: 'full', checked: 'full',
      findings: [{ module: 'security', ruleId: 'sec-sqli', severity: 'error', title: 'SQLi', body: 'Concatenated SQL', file: '../src/db.js', line: 42 }],
    });
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs[0].results.length, 1);
    assert.equal(sarif.runs[0].results[0].level, 'error');
    assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'src/db.js');
    assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.region.startLine, 42);
  });
});

describe('GT-C.2 real PostgreSQL 16 end-to-end evidence chain & assessRefundClaim (control pairs)', () => {
  let pg; let sql; let mailCaptureDir; let savedEnv;
  const ENV_KEYS = ['STRIPE_SECRET_KEY', 'GATETEST_EVIDENCE_HMAC_SECRET', 'MAIL_PROVIDER', 'GATETEST_MAIL_CAPTURE_DIR', 'SESSION_SECRET', 'RESEND_API_KEY'];

  before(async () => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    pg = startLocalPg();
    if (!pg.available) {
      if (process.env.GATETEST_REQUIRE_PG === '1') throw new Error(`GATETEST_REQUIRE_PG=1 but PostgreSQL is unavailable: ${pg.reason}`);
      return;
    }
    const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
    assert.equal((await runMigrations(adapter, SCHEMA_DIR)).status, 'applied');
    gate.useAdapterForTests(adapter);
    sql = createSql(pg.url, {}, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
    mailCaptureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-c2-e2e-mail-'));
  });

  after(async () => {
    for (const [k, v] of Object.entries(savedEnv || {})) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (mailCaptureDir) fs.rmSync(mailCaptureDir, { recursive: true, force: true });
    gate.useAdapterForTests(null);
    await closePools();
    if (pg && pg.available) pg.stop();
  });

  const skipNoPg = (t) => { if (pg && pg.available) return false; t.skip(`NOT CHECKED: ${pg && pg.reason}`); return true; };

  it('POSITIVE CONTROL: consent -> session -> scan -> email -> status download -> verifyChain -> assessRefundClaim (B2B + EU consumer waiver)', async (t) => {
    if (skipNoPg(t)) return;
    process.env.STRIPE_SECRET_KEY = 'sk_test_' + '0'.repeat(16);
    process.env.GATETEST_EVIDENCE_HMAC_SECRET = TEST_HMAC;
    process.env.MAIL_PROVIDER = 'capture';
    process.env.GATETEST_MAIL_CAPTURE_DIR = mailCaptureDir;
    process.env.SESSION_SECRET = '0'.repeat(32);

    const consentRoute = loadConsentRouteWithSql(sql);
    const statusRoute = loadTsRoute('app/api/scan/status/route.ts', {
      'next/server': makeNextServerMock(),
      '../../../lib/db': { getDb: () => sql },
      '@/app/lib/ci-fix-notice': { loadCiFixNotice: async () => null },
      '@/app/lib/verified-account': {
        accountFromToken: (tok) => (tok === 'tok-alice'
          ? { state: 'verified', email: ALICE, login: 'alice' }
          : tok === 'tok-hans'
            ? { state: 'verified', email: EU_BUYER, login: 'hans' }
            : { state: 'signed_out' }),
      },
    });

    // 1A. B2B buyer submits clickwrap consent via POST /api/checkout/consent.
    const b2bConsentRes = await consentRoute.POST({
      json: async () => ({ tier: 'full', repoUrl: REPO, termsAccepted: true, businessInTrade: 'business', immediateDeliveryWaiver: true, termsVersion: consentReceipt.CURRENT_TERMS_VERSION }),
      cookies: { get: (k) => (k === 'gatetest_customer' ? { value: 'tok-alice' } : undefined) },
      headers: new Headers({ 'x-forwarded-for': '203.0.113.40', 'user-agent': 'GateTestE2E/1.0' }),
    });
    assert.equal(b2bConsentRes.status, 200);
    const b2bReceiptId = b2bConsentRes.body.consentReceiptId;
    assert.match(b2bReceiptId, /^cr_/);

    // Link receipt to checkout session via real consent-receipt store.
    const b2bSessionId = 'cs_test_e2e_b2b_001';
    const b2bScanId = 'scan-e2e-b2b-001';
    const b2bTenant = consentReceipt.tenantIdForCheckout('full', { repoUrl: REPO });
    await consentReceipt.createCheckoutSessionWithConsent(sql, {
      tenantId: b2bTenant, tier: 'full', receiptId: b2bReceiptId,
      createSession: async () => ({ id: b2bSessionId }),
    });
    await sql`INSERT INTO customers (id, email, github_login) VALUES ('cust-e2e-alice', ${ALICE}, 'alice') ON CONFLICT (email) DO NOTHING`;
    await sql`INSERT INTO scans (id, session_id, payment_intent_id, customer_email, repo_url, tier, status)
      VALUES (${b2bScanId}, ${b2bSessionId}, 'pi_e2e_1', ${ALICE}, ${REPO}, 'full', 'pending')`;

    // Run paid scan -> SCAN_STARTED + SCAN_COMPLETED.
    const { runScanJob } = loadScanExecutorWithSql(sql);
    const runRes = await runScanJob({
      jobId: 'job-e2e-1', sessionId: b2bSessionId, paymentIntentId: 'pi_e2e_1',
      repoUrl: REPO, tier: 'full', scanId: b2bScanId, customerEmail: ALICE, paid: true,
    });
    assert.equal(runRes.result.status, 'complete');

    // Deliver email -> REPORT_EMAIL_DELIVERED.
    const emailOut = await sendRepoDigest({ repoUrl: REPO, customerEmail: ALICE, sql, scanId: b2bScanId });
    assert.equal(emailOut.email.ok, true);

    // Download JSON report via GET /api/scan/status?id=...&download=1 -> REPORT_DOWNLOADED.
    const dlRes = await statusRoute.GET({
      nextUrl: { searchParams: { get: (k) => (k === 'id' ? b2bSessionId : k === 'download' ? '1' : null) } },
      cookies: { get: (k) => (k === 'gatetest_customer' ? { value: 'tok-alice' } : undefined) },
      headers: new Headers({ 'x-forwarded-for': '203.0.113.40', 'user-agent': 'GateTestE2E/1.0' }),
    });
    assert.equal(dlRes.status, 200);
    assert.match(dlRes.headers.get('content-disposition') || '', /attachment; filename="gatetest-scan-/);

    // Verify full global audit_log hash chain & assessRefundClaim (automatic consent linkage!).
    const chainCheck = await auditLog.verifyChain(sql);
    assert.equal(chainCheck.ok, true);
    const aliceActor = payloads.resolveCustomerActor({ email: ALICE, hmacSecret: TEST_HMAC });
    const b2bAssessed = await assessRefundClaim(sql, b2bScanId, { reason: 'non_delivery', customerActor: aliceActor });
    assert.equal(b2bAssessed.hashIntact, true);
    assert.equal(b2bAssessed.truncated, false);
    assert.equal(b2bAssessed.eventCount, 5, 'consent + started + completed + email_delivered + downloaded');
    assert.equal(b2bAssessed.evaluation.decision, 'DOES_NOT_QUALIFY');
    assert.equal(b2bAssessed.evaluation.reason, 'DELIVERED_FINAL_B2B_CGA_FTA_EXCLUDED');
    assert.equal(b2bAssessed.evaluation.summary.hasConsentRecord, true);
    assert.equal(b2bAssessed.evaluation.summary.b2bInTrade, true);
    assert.equal(b2bAssessed.evaluation.summary.immediateConsent, true);
    assert.equal(b2bAssessed.evaluation.summary.delivered, true);
    assert.equal(b2bAssessed.evaluation.deliveryProof.length, 2);
    assert.ok(b2bAssessed.disputePacket && b2bAssessed.disputePacket.consent_receipt);
    assert.equal(b2bAssessed.disputePacket.consent_receipt.b2bInTrade, true);
    assert.equal(b2bAssessed.disputePacket.consent_receipt.immediateDeliveryConsent, true);
    assert.ok(!JSON.stringify(b2bAssessed).includes(ALICE), 'no raw email in evidence or dispute packet');
    assert.ok(!JSON.stringify(b2bAssessed).includes('203.0.113.40'), 'no raw IP in evidence or dispute packet');

    // 1B. EU consumer (anonymous at consent time) with immediate-delivery waiver -> DELIVERED_FINAL_WITH_CONSENT.
    const euConsentRes = await consentRoute.POST({
      json: async () => ({ tier: 'full', repoUrl: REPO_EU, jurisdiction: 'DE', termsAccepted: true, businessInTrade: 'consumer', immediateDeliveryWaiver: true, termsVersion: consentReceipt.CURRENT_TERMS_VERSION }),
      cookies: { get: () => undefined },
      headers: new Headers({ 'x-forwarded-for': '198.51.100.7', 'user-agent': 'EuBrowser/1.0' }),
    });
    assert.equal(euConsentRes.status, 200);
    const euReceiptId = euConsentRes.body.consentReceiptId;
    const euSessionId = 'cs_test_e2e_eu_001';
    const euScanId = 'scan-e2e-eu-001';
    await consentReceipt.createCheckoutSessionWithConsent(sql, {
      tenantId: consentReceipt.tenantIdForCheckout('full', { repoUrl: REPO_EU }), tier: 'full', receiptId: euReceiptId,
      createSession: async () => ({ id: euSessionId }),
    });
    await sql`INSERT INTO scans (id, session_id, payment_intent_id, customer_email, repo_url, tier, status)
      VALUES (${euScanId}, ${euSessionId}, 'pi_e2e_eu', ${EU_BUYER}, ${REPO_EU}, 'full', 'pending')`;
    await runScanJob({
      jobId: 'job-e2e-eu', sessionId: euSessionId, paymentIntentId: 'pi_e2e_eu',
      repoUrl: REPO_EU, tier: 'full', scanId: euScanId, customerEmail: EU_BUYER, paid: true,
    });
    await statusRoute.GET({
      nextUrl: { searchParams: { get: (k) => (k === 'id' ? euSessionId : k === 'download' ? '1' : null) } },
      cookies: { get: (k) => (k === 'gatetest_customer' ? { value: 'tok-hans' } : undefined) },
      headers: new Headers({ 'x-forwarded-for': '198.51.100.7', 'user-agent': 'EuBrowser/1.0' }),
    });
    const euAssessed = await assessRefundClaim(sql, euScanId, { reason: 'changed_mind', jurisdiction: 'DE' });
    assert.equal(euAssessed.hashIntact, true);
    assert.equal(euAssessed.evaluation.decision, 'DOES_NOT_QUALIFY');
    assert.equal(euAssessed.evaluation.reason, 'DELIVERED_FINAL_WITH_CONSENT');
    assert.equal(euAssessed.evaluation.summary.hasConsentRecord, true);
    assert.equal(euAssessed.evaluation.summary.b2bInTrade, false);
    assert.equal(euAssessed.evaluation.summary.immediateConsent, true);
    assert.equal(euAssessed.evaluation.summary.delivered, true);
    assert.ok(euAssessed.disputePacket && euAssessed.disputePacket.consent_receipt.immediateDeliveryConsent === true);

    // 1C. Cart checkout consent (tier="cart", GT-C.8 + GT-C.2) records legal.consent_accepted with verified actor & HMAC PII hashing.
    const cartConsentRes = await consentRoute.POST({
      json: async () => ({ tier: 'cart', termsAccepted: true, businessInTrade: 'business', immediateDeliveryWaiver: true, termsVersion: consentReceipt.CURRENT_TERMS_VERSION }),
      cookies: { get: (k) => (k === 'gatetest_customer' ? { value: 'tok-alice' } : undefined) },
      headers: new Headers({ 'x-forwarded-for': '203.0.113.44', 'user-agent': 'GateTestCart/1.0' }),
    });
    assert.equal(cartConsentRes.status, 200);
    const cartReceiptId = cartConsentRes.body.consentReceiptId;
    assert.match(cartReceiptId, /^cr_/);
    const cartEvRows = await sql`SELECT actor, metadata FROM audit_log WHERE action = ${EVIDENCE_ACTIONS.CONSENT_ACCEPTED} AND resource_type = 'consent_receipt' AND resource_id = ${cartReceiptId}`;
    assert.equal(cartEvRows.length, 1);
    assert.equal(cartEvRows[0].actor, aliceActor);
    assert.equal(cartEvRows[0].metadata.tier, 'cart');
    assert.equal(cartEvRows[0].metadata.b2bInTrade, true);
    assert.equal(cartEvRows[0].metadata.immediateDeliveryConsent, true);
    const cartJson = JSON.stringify(cartEvRows[0]);
    assert.ok(!cartJson.includes(ALICE) && !cartJson.includes('203.0.113.44'), 'no raw PII in cart consent evidence');
  });

  it('POSITIVE + NEGATIVE CONTROL: report download endpoints (/api/v1/scans/:id SARIF/JSON & /api/account/clients HTML/CSV)', async (t) => {
    if (skipNoPg(t)) return;
    process.env.GATETEST_EVIDENCE_HMAC_SECRET = TEST_HMAC;
    const apiScanId = 'scn_e2e_sarif_001';
    await hooks.recordScanStarted(sql, { scanId: apiScanId, tier: 'full' });
    await hooks.recordScanCompleted(sql, { scanId: apiScanId, tier: 'full', result: { modules: [{ name: 'security', status: 'failed', issues: 1 }], totalIssues: 1 } });

    const makeV1Route = (resultJson) => loadTsRoute('app/api/v1/scans/[id]/route.ts', {
      'next/server': makeNextServerMock(),
      '@/app/lib/api-key': { authenticateApiKey: async () => ({ ok: true, key: { id: 'key_99' } }), recordApiCall: async () => {} },
      '@/app/lib/db': { getDb: () => sql },
      '@/app/lib/scan-queue-store': {
        getScanByEventId: async () => ({ status: 'done', triggered_by: 'api_key:key_99', metadata: { url: REPO, suite: 'full' }, result_json: resultJson }),
        publicStatusFor: () => 'completed',
      },
    });
    // Negative control: SARIF download on NOT_CHECKED scan returns 409 and writes ZERO rows.
    const ncId = 'scn_e2e_sarif_nc';
    const ncRes = await makeV1Route({ engineMeta: { gateStatus: 'NOT_CHECKED' }, findings: [] }).GET(
      { nextUrl: { searchParams: new URLSearchParams('format=sarif') } },
      { params: Promise.resolve({ id: ncId }) },
    );
    assert.equal(ncRes.status, 409);
    assert.equal((await loadScanEvidence(sql, ncId)).events.length, 0);

    // Positive control: SARIF & JSON downloads record REPORT_DOWNLOADED with exact format.
    const v1Ok = makeV1Route({ findings: [{ module: 'security', ruleId: 'sec-xss', severity: 'error', title: 'XSS', body: 'Unsanitized HTML', file: 'app.js', line: 12 }], summary: { errors: 1, warnings: 0, info: 0, modulesRun: 1, durationMs: 40 } });
    const sarifRes = await v1Ok.GET({ nextUrl: { searchParams: new URLSearchParams('format=sarif') } }, { params: Promise.resolve({ id: apiScanId }) });
    assert.equal(sarifRes.status, 200);
    assert.equal(sarifRes.body.version, '2.1.0');
    assert.match(sarifRes.headers.get('content-disposition') || '', /\.sarif\.json"/);
    const jsonDlRes = await v1Ok.GET({ nextUrl: { searchParams: new URLSearchParams('download=1') } }, { params: Promise.resolve({ id: apiScanId }) });
    assert.equal(jsonDlRes.status, 200);
    assert.match(jsonDlRes.headers.get('content-disposition') || '', /\.json"/);

    const apiLoaded = await loadScanEvidence(sql, apiScanId);
    assert.equal(apiLoaded.hashIntact, true);
    assert.deepEqual(apiLoaded.events.map((e) => [e.action, e.metadata.format || null]), [
      [EVIDENCE_ACTIONS.SCAN_STARTED, null],
      [EVIDENCE_ACTIONS.SCAN_COMPLETED, null],
      [EVIDENCE_ACTIONS.REPORT_DOWNLOADED, 'sarif'],
      [EVIDENCE_ACTIONS.REPORT_DOWNLOADED, 'json'],
    ]);

    // Agency client report HTML & two-tenant (Alice vs Bob) attribution CSV isolation (HMAC set + unset).
    const makeClientsRoute = (acct) => loadTsRoute('app/api/account/clients/route.ts', {
      'next/server': makeNextServerMock(),
      '@/app/lib/db': { getDb: () => sql },
      '@/app/lib/password-auth-http': { csrfOk: () => true },
      '@/app/lib/verified-account': { sessionAccount: async () => acct, emailNotVerified: () => ({ status: 403 }) },
      '@/app/lib/client-groups-store': {
        periodRange: () => ({ period: '2026-12' }),
        listClientsWithAttribution: async () => ({ clients: [{ id: 'cli_7', name: 'Acme Client' }], unattributed: null }),
        renderAttributionCsv: () => 'client,scans\nAcme,1\n',
        renderClientReport: () => '<html>Acme</html>',
      },
    });
    const aliceClients = makeClientsRoute({ state: 'verified', email: ALICE, login: 'alice' });
    const bobClients = makeClientsRoute({ state: 'verified', email: BOB, login: 'bob' });
    const ua = new Headers({ 'user-agent': 'AgencyUA/1.0' });
    assert.equal((await aliceClients.GET({ nextUrl: new URL('https://gatetest.io/api/account/clients?period=2026-12&report=cli_7'), headers: ua })).status, 200);
    assert.equal((await aliceClients.GET({ nextUrl: new URL('https://gatetest.io/api/account/clients?period=2026-12&format=csv'), headers: ua })).status, 200);
    assert.equal((await bobClients.GET({ nextUrl: new URL('https://gatetest.io/api/account/clients?period=2026-12&format=csv'), headers: ua })).status, 200);

    const aliceActor = payloads.resolveCustomerActor({ email: ALICE, login: 'alice', hmacSecret: TEST_HMAC });
    const bobActor = payloads.resolveCustomerActor({ email: BOB, login: 'bob', hmacSecret: TEST_HMAC });
    assert.notEqual(aliceActor, bobActor);
    const htmlEvidence = await loadScanEvidence(sql, 'client:cli_7:2026-12', { resourceType: 'client_report' });
    assert.equal(htmlEvidence.hashIntact, true);
    assert.equal(htmlEvidence.events.length, 1);
    assert.equal(htmlEvidence.events[0].metadata.format, 'html');
    const aliceCsv = await loadScanEvidence(sql, `attribution:${aliceActor}:2026-12`, { resourceType: 'client_report' });
    const bobCsv = await loadScanEvidence(sql, `attribution:${bobActor}:2026-12`, { resourceType: 'client_report' });
    assert.equal(aliceCsv.events.length, 1);
    assert.equal(aliceCsv.events[0].actor, aliceActor);
    assert.equal(bobCsv.events.length, 1);
    assert.equal(bobCsv.events[0].actor, bobActor);
    assert.equal((await loadScanEvidence(sql, 'attribution:2026-12', { resourceType: 'client_report' })).events.length, 0, 'no shared cross-tenant CSV resourceId');

    // Control with HMAC secret UNSET: Alice & Bob still isolated via login; missing login fails closed (null, no shared fallback).
    delete process.env.GATETEST_EVIDENCE_HMAC_SECRET;
    assert.equal((await aliceClients.GET({ nextUrl: new URL('https://gatetest.io/api/account/clients?period=2026-12&format=csv'), headers: ua })).status, 200);
    assert.equal((await bobClients.GET({ nextUrl: new URL('https://gatetest.io/api/account/clients?period=2026-12&format=csv'), headers: ua })).status, 200);
    const aliceNoHmac = await loadScanEvidence(sql, 'attribution:customer:alice:2026-12', { resourceType: 'client_report' });
    const bobNoHmac = await loadScanEvidence(sql, 'attribution:customer:bob:2026-12', { resourceType: 'client_report' });
    assert.equal(aliceNoHmac.events.length, 1);
    assert.equal(aliceNoHmac.events[0].actor, 'customer:alice');
    assert.equal(bobNoHmac.events.length, 1);
    assert.equal(bobNoHmac.events[0].actor, 'customer:bob');
    assert.equal(payloads.buildClientReportDownloadedEvent({ email: ALICE, login: null, period: '2026-12', format: 'csv', hmacSecret: '' }), null);
    process.env.GATETEST_EVIDENCE_HMAC_SECRET = TEST_HMAC;
  });

  it('NEGATIVE CONTROL: failed / undelivered scan with consent accepted flags missing delivery honestly and qualifies for rerun/refund', async (t) => {
    if (skipNoPg(t)) return;
    process.env.GATETEST_EVIDENCE_HMAC_SECRET = TEST_HMAC;
    const consentRoute = loadConsentRouteWithSql(sql);
    const cRes = await consentRoute.POST({
      json: async () => ({ tier: 'full', repoUrl: REPO_FAIL, termsAccepted: true, businessInTrade: 'business', immediateDeliveryWaiver: true, termsVersion: consentReceipt.CURRENT_TERMS_VERSION }),
      cookies: { get: (k) => (k === 'gatetest_customer' ? { value: 'tok-alice' } : undefined) },
      headers: new Headers({ 'x-forwarded-for': '203.0.113.55', 'user-agent': 'GateTestE2E/1.0' }),
    });
    const receiptId = cRes.body.consentReceiptId;
    const failSessionId = 'cs_test_e2e_fail_001';
    const failScanId = 'scan-e2e-fail-001';
    await consentReceipt.createCheckoutSessionWithConsent(sql, {
      tenantId: consentReceipt.tenantIdForCheckout('full', { repoUrl: REPO_FAIL }), tier: 'full', receiptId,
      createSession: async () => ({ id: failSessionId }),
    });
    await sql`INSERT INTO scans (id, session_id, payment_intent_id, customer_email, repo_url, tier, status)
      VALUES (${failScanId}, ${failSessionId}, 'pi_e2e_fail', ${ALICE}, ${REPO_FAIL}, 'full', 'pending')`;

    const { runScanJob } = loadScanExecutorWithSql(sql, { loadError: new Error('internal worker crash') });
    const out = await runScanJob({
      jobId: 'job-e2e-fail', sessionId: failSessionId, paymentIntentId: 'pi_e2e_fail',
      repoUrl: REPO_FAIL, tier: 'full', scanId: failScanId, customerEmail: ALICE, paid: true,
    });
    assert.equal(out.result.status, 'failed');

    const firstClaim = await assessRefundClaim(sql, failScanId, { reason: 'non_delivery' });
    assert.equal(firstClaim.hashIntact, true);
    assert.equal(firstClaim.evaluation.summary.hasConsentRecord, true);
    assert.equal(firstClaim.evaluation.summary.delivered, false);
    assert.deepEqual(firstClaim.evaluation.deliveryProof, []);
    assert.equal(firstClaim.evaluation.decision, 'QUALIFIES_RERUN_ONLY');
    assert.equal(firstClaim.evaluation.reason, 'NON_DELIVERED_RERUN_FIRST');
    assert.equal(firstClaim.disputePacket, null);

    const afterRerunClaim = await assessRefundClaim(sql, failScanId, { reason: 'non_delivery', priorRerunFailed: true });
    assert.equal(afterRerunClaim.hashIntact, true);
    assert.equal(afterRerunClaim.evaluation.decision, 'QUALIFIES_REFUND');
    assert.equal(afterRerunClaim.evaluation.reason, 'NON_DELIVERED_RERUN_FAILED');
    assert.equal(afterRerunClaim.disputePacket, null);

    // Fail-closed controls: (a) real DB errors in linked-consent lookup rethrow (never swallow as "no consent");
    // (b) 42P01 (missing table) degrades cleanly; (c) consent rows hitting limit set truncated = true.
    const makeFaultSql = (err) => Object.assign(async () => { throw err; }, { query: async () => [] });
    await assert.rejects(() => assessRefundClaim(makeFaultSql(Object.assign(new Error('permission denied for table checkout_consent_receipts'), { code: '42501' })), 'scan-db-err'), /permission denied/);
    const missingTbl = await assessRefundClaim(makeFaultSql(Object.assign(new Error('relation "checkout_consent_receipts" does not exist'), { code: '42P01' })), 'scan-no-tbl');
    assert.equal(missingTbl.evaluation.reason, 'NO_EVIDENCE_EVENTS_RECORDED');

    const truncReceipt = 'cr_e2e_trunc_limit';
    const truncScan = 'scan-e2e-trunc-limit';
    for (let i = 0; i < 10; i += 1) {
      await hooks.recordConsentAccepted(sql, {
        receiptId: truncReceipt, tier: 'full',
        input: { termsAccepted: true, businessInTrade: 'business', immediateDeliveryWaiver: true, termsVersion: consentReceipt.CURRENT_TERMS_VERSION },
      });
    }
    await hooks.recordScanCompleted(sql, { scanId: truncScan, tier: 'full', result: { modules: [{ name: 'syntax', status: 'passed' }], totalIssues: 0 } });
    await hooks.recordReportEmailDelivered(sql, { scanId: truncScan, providerMessageId: 'msg-trunc' });
    const truncRes = await assessRefundClaim(sql, truncScan, { reason: 'non_delivery', consentReceiptId: truncReceipt });
    assert.equal(truncRes.truncated, true);
    assert.equal(truncRes.evaluation.decision, 'HUMAN_LEGAL_REVIEW');
    assert.equal(truncRes.evaluation.reason, 'LEDGER_HISTORY_TRUNCATED');
    assert.equal(truncRes.disputePacket, null);
  });

  it('TAMPER CONTROL: mutating a PostgreSQL audit_log row breaks hash chain and fails closed with no dispute packet', async (t) => {
    if (skipNoPg(t)) return;
    process.env.GATETEST_EVIDENCE_HMAC_SECRET = TEST_HMAC;
    const scanId = 'scan-e2e-b2b-001';
    const beforeTamper = await assessRefundClaim(sql, scanId, { reason: 'non_delivery' });
    assert.equal(beforeTamper.hashIntact, true);
    assert.equal(beforeTamper.evaluation.decision, 'DOES_NOT_QUALIFY');

    // Mutate the linked legal.consent_accepted row directly in PostgreSQL.
    const consentRows = await sql`
      SELECT id FROM audit_log
      WHERE action = ${EVIDENCE_ACTIONS.CONSENT_ACCEPTED} AND resource_type = 'consent_receipt'
      ORDER BY id ASC LIMIT 1`;
    assert.equal(consentRows.length, 1);
    const tamperedId = consentRows[0].id;
    await sql`UPDATE audit_log SET metadata = jsonb_set(metadata, '{b2bInTrade}', 'false'::jsonb) WHERE id = ${tamperedId}`;

    const chainRes = await auditLog.verifyChain(sql);
    assert.equal(chainRes.ok, false);
    assert.equal(String(chainRes.brokenAt), String(tamperedId));

    const loaded = await loadScanEvidence(sql, scanId);
    assert.equal(loaded.hashIntact, false);

    const assessed = await assessRefundClaim(sql, scanId, { reason: 'non_delivery' });
    assert.equal(assessed.hashIntact, false);
    assert.equal(assessed.evaluation.decision, 'HUMAN_LEGAL_REVIEW');
    assert.equal(assessed.evaluation.reason, 'LEDGER_INTEGRITY_FAILED');
    assert.equal(assessed.disputePacket, null);
  });
});
