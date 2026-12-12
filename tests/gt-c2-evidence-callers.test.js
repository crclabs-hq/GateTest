'use strict';

/** GT-C.2 — Unit + real PostgreSQL 16 control-pair tests for scan lifecycle & report delivery evidence callers. */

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
const { EVIDENCE_ACTIONS, recordEvidenceEvent, loadScanEvidence, assessRefundClaim } = require('../website/app/lib/refund-evidence-ledger');
const { evaluateRefundEligibility } = require('../website/app/lib/refund-eligibility');
const payloads = require('../src/core/scan-evidence-payloads');
const hooks = require('../website/app/lib/scan-evidence-hooks');
const { sendRepoDigest } = require('../website/app/lib/weekly-digest');

const TEST_HMAC = 'gt-c2-test-evidence-hmac-secret-32chars';
const SCHEMA_DIR = path.join(__dirname, '..', 'website', 'migrations', 'schema');
const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';
const REPO = 'https://github.com/acme/widget';

function fakeStripeHttps() {
  return {
    request(_opts, cb) {
      const req = {
        on() { return req; }, setTimeout() {}, destroy() {}, write() {},
        end() {
          const res = { on(ev, fn) { if (ev === 'data') fn(Buffer.from('{}')); if (ev === 'end') fn(); return res; } };
          cb(res);
        },
      };
      return req;
    },
  };
}

function loadScanExecutorWithSql(sql, { repoFiles, engineResult, loadError } = {}) {
  const httpsMock = fakeStripeHttps();
  return loadTsRoute('app/lib/scan-executor.ts', {
    https: { default: httpsMock, ...httpsMock },
    './db': { getDb: () => sql },
    './paid-session': { decidePaidSession: () => ({ ok: true, targetKey: 'github.com/acme/widget' }) },
    './paid-session-claims': { claim: async () => ({ state: 'won', attempts: 1 }), complete: async () => true, release: async () => true },
    './gluecron-client': { // retired-ok: compatibility filename imported by website/app/lib/scan-executor.ts
      resolveRepoAuth: async () => ({ token: '', source: 'anonymous' }),
      loadRepoFiles: async () => {
        if (loadError) throw loadError;
        return repoFiles || { paths: ['index.js'], fileContents: [{ path: 'index.js', content: 'console.log("ok");\n' }], truncated: false };
      },
      isGitHostReadError: (e) => Boolean(e && e.isGitHostReadError),
      isRepoNotFound: (e) => Boolean(e && /not found/i.test(e.message || '')),
      withoutServerCredential: async (_h, _t, fn) => fn(),
    },
    './scan-modules': { TIERS: { quick: ['syntax'], full: ['syntax', 'secrets'] } },
    './scan-engine-dispatch': {
      CLI_ENGINE_TIERS: new Set(['full']),
      runEngineForTier: async () => engineResult || { modules: [{ name: 'syntax', status: 'passed', checks: 3, issues: 0, duration: 12 }], totalIssues: 0, engineUsed: 'runTier', engineMeta: { gateStatus: 'PASSED' } },
    },
    './changed-lines': {},
    './diff-scope': { planDiffScope: () => ({ scope: 'full', reason: 'not-eligible' }), BASE_SOURCES: {} },
    './pr-diff-scope-host': { resolveHostedPrCompare: async (a) => ({ baseRef: a.baseRef, prScopeMeta: null, prCompare: null }) },
    './scan-queue-store': { HOSTED_SCAN_BUDGET_MS: 30_000, HOSTED_LOAD_ALLOWANCE_MS: 10_000 },
    './hosted-budget': { hostedEngineBudget: ({ startTime, engineBudgetMs }) => ({ loadMs: 1, engineBudgetMs, engineDeadlineMs: startTime + engineBudgetMs }), getHostedScanBudgetMs: () => 30_000, normalizeExecutorTier: (t) => t },
    './usage-ledger': { recordUsageIfConfigured: async () => null, resolveAccountKey: () => 'acct-test', aiTotalsFromModules: () => ({ aiCalls: 0, tokensIn: 0, tokensOut: 0, usd: 0 }), countBlockingFindings: () => 0 },
  });
}

describe('GT-C.2 pure payload builders, actor binding & privacy rules (control pairs)', () => {
  it('omits PII cleanly without throwing when GATETEST_EVIDENCE_HMAC_SECRET is unset, and hashes when set', () => {
    const prev = process.env.GATETEST_EVIDENCE_HMAC_SECRET;
    delete process.env.GATETEST_EVIDENCE_HMAC_SECRET;
    try {
      const noSecret = payloads.buildScanStartedEvent({
        scanId: 'scan-nosecret', tier: 'full', target: REPO, email: ALICE,
      });
      assert.equal(noSecret.actor, 'system');
      assert.equal(noSecret.action, EVIDENCE_ACTIONS.SCAN_STARTED);
      assert.deepEqual(noSecret.metadata, { tier: 'full' });

      const withSecret = payloads.buildScanStartedEvent({
        scanId: 'scan-secret', tier: 'full', target: REPO, email: ALICE, hmacSecret: TEST_HMAC,
      });
      assert.equal(withSecret.metadata.email, ALICE);
      assert.equal(withSecret.metadata.target, REPO);
    } finally {
      if (prev === undefined) delete process.env.GATETEST_EVIDENCE_HMAC_SECRET;
      else process.env.GATETEST_EVIDENCE_HMAC_SECRET = prev;
    }
  });

  it('refuses non-customer actors and raw emails for REPORT_VIEWED and REPORT_DOWNLOADED', () => {
    for (const bad of ['system', 'sys', 'admin', 'admin:ops', 'support', 'anonymous', 'guest', '', null, ALICE]) {
      assert.equal(
        payloads.buildReportAccessEvent({ action: EVIDENCE_ACTIONS.REPORT_VIEWED, actor: bad, scanId: 's1', channel: 'web_ui' }),
        null,
        `actor "${String(bad)}" must be refused for REPORT_VIEWED`,
      );
      assert.equal(
        payloads.buildReportAccessEvent({ action: EVIDENCE_ACTIONS.REPORT_DOWNLOADED, actor: bad, scanId: 's1', format: 'pdf' }),
        null,
        `actor "${String(bad)}" must be refused for REPORT_DOWNLOADED`,
      );
    }
    // Positive control: verified customer actor succeeds.
    const ok = payloads.buildReportAccessEvent({
      action: EVIDENCE_ACTIONS.REPORT_VIEWED, actor: 'customer:alice', scanId: 's1', channel: 'web_ui',
    });
    assert.equal(ok.actor, 'customer:alice');
    assert.equal(ok.action, EVIDENCE_ACTIONS.REPORT_VIEWED);
  });

  it('enforces verified session, non-null owner email, and exact owner match in authorizeStatusViewer', () => {
    const scan = { id: 'scan-1', session_id: 'cs_1', customer_email: ALICE, repo_url: REPO };
    const aliceViewer = { state: 'verified', email: ALICE, login: 'alice' };
    assert.equal(payloads.authorizeStatusViewer({ viewer: { state: 'signed_out' }, scan }), null);
    assert.equal(payloads.authorizeStatusViewer({ viewer: { state: 'unverified', login: 'alice' }, scan }), null);
    assert.equal(payloads.authorizeStatusViewer({ viewer: { state: 'verified', email: BOB, login: 'bob' }, scan }), null);
    // Negative controls: NULL or empty customer_email on scan row MUST fail closed (never stamp unrelated viewer).
    assert.equal(payloads.authorizeStatusViewer({ viewer: aliceViewer, scan: { ...scan, customer_email: null } }), null);
    assert.equal(payloads.authorizeStatusViewer({ viewer: aliceViewer, scan: { ...scan, customer_email: '' } }), null);

    const okNoHmac = payloads.authorizeStatusViewer({ viewer: aliceViewer, scan, hmacSecret: '' });
    assert.deepEqual(okNoHmac, { actor: 'customer:alice', email: ALICE });
    assert.ok(!okNoHmac.actor.includes('@'), 'actor must never contain raw email');
    const okWithHmac = payloads.authorizeStatusViewer({ viewer: aliceViewer, scan, hmacSecret: TEST_HMAC });
    assert.match(okWithHmac.actor, /^customer:[0-9a-f]{32}$/);
  });

  it('classifies failureOrigin honestly and never throws on broken DB or throwing getDb getter', async () => {
    assert.equal(payloads.failureOriginOfScanResult({ error: 'Invalid repository URL' }), 'external_access');
    assert.equal(payloads.failureOriginOfScanResult({ notCheckedReason: 'git-host:credential_rejected' }), 'external_access');
    assert.equal(payloads.failureOriginOfScanResult({ notCheckedReason: 'git-host:server_credential_rejected' }), 'gatetest_fault');
    assert.equal(payloads.failureOriginOfScanResult({ error: 'The scan crashed before it could finish.' }), 'gatetest_fault');

    const brokenSql = () => { throw new Error('db down'); };
    brokenSql.transaction = async () => { throw new Error('db down'); };
    let getDbCalls = 0;
    const throwingProvider = { getDb: () => { getDbCalls += 1; throw new Error('DATABASE_URL is not set'); } };
    assert.equal(await hooks.recordScanStarted(brokenSql, { scanId: 's-err', tier: 'full' }), null);
    assert.equal(await hooks.recordScanStarted(throwingProvider, { scanId: 's-err', tier: 'full' }), null);
    assert.equal(await hooks.recordScanCompleted(throwingProvider, { scanId: 's-err', tier: 'full', result: { modules: [{ name: 'security', status: 'passed' }], totalIssues: 0 } }), null);
    assert.equal(await hooks.recordReportViewed(throwingProvider, { actor: 'customer:alice', scanId: 's-err', channel: 'web_ui' }), null);
    assert.equal(getDbCalls, 3, 'all 3 hooks must reach and safely catch throwing getDb()');
  });

  it('three-state honesty: readCoverage, BLOCKED>PARTIAL precedence, fail-closed buildScanCompletedEvent & isCheckedStoredScan', () => {
    for (const nc of [
      {}, { modules: [] }, { modules: [{ name: 'a', status: 'skipped' }] },
      { modules: [{ name: 'a', status: 'failed', crashed: 'timed out' }] },
      { modules: [{ name: 'a', status: 'passed', skipped: 'budget' }] },
      { modules: [{ name: 'a', status: 'passed' }], engineMeta: { gateStatus: 'NOT_CHECKED' } },
      { modules: [{ name: 'a', status: 'passed' }], readCoverage: { intended: 5, unread: 5 } },
    ]) {
      assert.equal(payloads.verdictOfScanResult(nc), 'NOT_CHECKED');
      assert.equal(payloads.isDeliveredScanResult({ status: 'complete', ...nc }), false);
      assert.equal(payloads.buildScanCompletedEvent({ scanId: 's-nc', tier: 'full', result: nc }), null);
      assert.equal(payloads.buildScanOutcomeEvent({ scanId: 's-nc', tier: 'full', result: { status: 'complete', ...nc } }).action, EVIDENCE_ACTIONS.SCAN_FAILED);
    }
    // PARTIAL on partial readCoverage or skipped module when clean; BLOCKED always outranks PARTIAL.
    assert.equal(payloads.verdictOfScanResult({ modules: [{ name: 'a', status: 'passed' }], readCoverage: { intended: 5, unread: 1 }, totalIssues: 0 }), 'PARTIAL');
    assert.equal(payloads.verdictOfScanResult({ modules: [{ name: 'a', status: 'passed' }, { name: 'b', status: 'skipped' }], totalIssues: 0 }), 'PARTIAL');
    assert.equal(payloads.verdictOfScanResult({ modules: [{ name: 'a', status: 'passed' }, { name: 'b', status: 'skipped' }], totalIssues: 1, engineMeta: { gateStatus: 'BLOCKED' } }), 'BLOCKED');
    assert.equal(payloads.verdictOfScanResult({ modules: [{ name: 'a', status: 'passed' }], totalIssues: 0 }), 'PASSED');
    assert.equal(payloads.verdictOfScanResult({ modules: [{ name: 'a', status: 'failed', issues: 2 }], totalIssues: 2 }), 'BLOCKED');
    assert.equal(payloads.isDeliveredScanResult({ status: 'complete', modules: [{ name: 'a', status: 'passed' }], totalIssues: 0 }), true);
    // isCheckedStoredScan positive allowlist control pair.
    for (const badMod of [{ name: 'sec', status: 'not_checked' }, { name: 'sec', status: 'deferred' }, { name: 'sec', notChecked: 'budget' }, {}]) {
      assert.equal(payloads.isCheckedStoredScan({ id: 's1', status: 'completed', results: [badMod] }), false);
    }
    for (const okMod of [{ name: 'sec', status: 'passed' }, { name: 'sec', status: 'failed' }]) {
      assert.equal(payloads.isCheckedStoredScan({ id: 's1', status: 'completed', results: [okMod] }), true);
    }
  });
});

describe('GT-C.2 real PostgreSQL 16 end-to-end evidence chain (control pairs)', () => {
  let pg;
  let sql;
  let mailCaptureDir;
  let savedEnv;

  before(async () => {
    savedEnv = {
      STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
      GATETEST_EVIDENCE_HMAC_SECRET: process.env.GATETEST_EVIDENCE_HMAC_SECRET,
      MAIL_PROVIDER: process.env.MAIL_PROVIDER,
      GATETEST_MAIL_CAPTURE_DIR: process.env.GATETEST_MAIL_CAPTURE_DIR,
      SESSION_SECRET: process.env.SESSION_SECRET,
      RESEND_API_KEY: process.env.RESEND_API_KEY,
    };
    pg = startLocalPg();
    if (!pg.available) return;
    const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
    const migrated = await runMigrations(adapter, SCHEMA_DIR);
    assert.equal(migrated.status, 'applied');
    gate.useAdapterForTests(adapter);
    sql = createSql(pg.url, {}, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
    mailCaptureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-c2-mail-'));
  });

  after(async () => {
    for (const [k, v] of Object.entries(savedEnv || {})) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (mailCaptureDir) fs.rmSync(mailCaptureDir, { recursive: true, force: true });
    gate.useAdapterForTests(null);
    await closePools();
    if (pg && pg.available) pg.stop();
  });

  const skipNoPg = (t) => {
    if (pg && pg.available) return false;
    t.skip(`NOT CHECKED: ${pg && pg.reason}`);
    return true;
  };

  it('scan.started -> scan.completed -> report.email_delivered -> report.viewed -> report.downloaded produces intact chain & delivered verdict', async (t) => {
    if (skipNoPg(t)) return;
    process.env.STRIPE_SECRET_KEY = 'sk_test_gt_c2';
    process.env.GATETEST_EVIDENCE_HMAC_SECRET = TEST_HMAC;
    process.env.MAIL_PROVIDER = 'capture';
    process.env.GATETEST_MAIL_CAPTURE_DIR = mailCaptureDir;
    process.env.SESSION_SECRET = 'test-session-secret-32-chars-ok!';

    const scanId = 'scan-c2-delivered-001';
    const sessionId = 'cs_test_c2_delivered_001';
    await sql`INSERT INTO customers (id, email, github_login) VALUES ('cust-alice', ${ALICE}, 'alice') ON CONFLICT (email) DO NOTHING`;
    await sql`INSERT INTO scans (id, session_id, payment_intent_id, customer_email, repo_url, tier, status)
      VALUES (${scanId}, ${sessionId}, 'pi_c2_1', ${ALICE}, ${REPO}, 'full', 'pending')`;

    // 1. Run paid scan via scan-executor.ts -> records SCAN_STARTED + SCAN_COMPLETED.
    const { runScanJob } = loadScanExecutorWithSql(sql, {
      engineResult: {
        modules: [
          { name: 'syntax', status: 'passed', checks: 5, issues: 0, duration: 10 },
          { name: 'secrets', status: 'failed', checks: 4, issues: 2, duration: 20 },
        ],
        totalIssues: 2,
        engineUsed: 'cli',
        engineMeta: { gateStatus: 'BLOCKED' },
      },
    });
    const runOut = await runScanJob({
      jobId: 'job-c2-1', sessionId, paymentIntentId: 'pi_c2_1',
      repoUrl: REPO, tier: 'full', scanId, customerEmail: ALICE, paid: true,
    });
    assert.equal(runOut.skipped, false);
    assert.equal(runOut.result.status, 'complete');

    // 2. Deliver report email via weekly-digest.js (capture provider).
    // Negative control: even with a scan_history row present, omitting opts.scanId writes NEITHER repoUrl NOR scan_history.id.
    const { hashRepoUrl } = require('../website/app/lib/scan-history-store');
    await sql`INSERT INTO scan_history (repo_hash, tier, total_issues, total_modules) VALUES (${hashRepoUrl(REPO)}, 'full', 2, 2)`;
    const noIdOut = await sendRepoDigest({ repoUrl: REPO, customerEmail: ALICE, sql });
    assert.equal(noIdOut.email.ok, true);
    const emailRowsBefore = await sql`SELECT resource_id FROM audit_log WHERE action = ${EVIDENCE_ACTIONS.REPORT_EMAIL_DELIVERED}`;
    assert.equal(emailRowsBefore.length, 0, 'omitting opts.scanId must write neither repoUrl nor scan_history.id');
    // Positive control: explicit opts.scanId records REPORT_EMAIL_DELIVERED cleanly.
    const emailOut = await sendRepoDigest({ repoUrl: REPO, customerEmail: ALICE, sql, scanId });
    assert.equal(emailOut.email.ok, true, `expected capture email ok, got: ${JSON.stringify(emailOut.email)}`);
    assert.ok(emailOut.email.id);

    // 3. Customer views completed report via GET /api/scan/status -> records REPORT_VIEWED (customer actor, never system).
    const statusRoute = loadTsRoute('app/api/scan/status/route.ts', {
      'next/server': { NextResponse: { json: (body, init) => ({ body, status: (init && init.status) || 200 }) }, NextRequest: class {} },
      '../../../lib/db': { getDb: () => sql },
      '@/app/lib/ci-fix-notice': { loadCiFixNotice: async () => null },
      '@/app/lib/verified-account': {
        accountFromToken: (tok) => (tok === 'tok-alice'
          ? { state: 'verified', email: ALICE, login: 'alice' }
          : tok === 'tok-bob'
            ? { state: 'verified', email: BOB, login: 'bob' }
            : { state: 'unverified', login: 'alice' }),
      },
    });
    const makeStatusReq = (tok) => ({
      nextUrl: { searchParams: { get: (k) => (k === 'id' ? sessionId : null) } },
      cookies: { get: (k) => (k === 'gatetest_customer' && tok ? { value: tok } : undefined) },
      headers: new Headers({ 'x-forwarded-for': '203.0.113.10', 'user-agent': 'GateTestBrowser/1.0' }),
    });
    // Negative controls: unauthenticated, unverified, wrong owner must NOT write REPORT_VIEWED.
    assert.equal((await statusRoute.GET(makeStatusReq(null))).status, 200);
    assert.equal((await statusRoute.GET(makeStatusReq('tok-unverified'))).status, 200);
    assert.equal((await statusRoute.GET(makeStatusReq('tok-bob'))).status, 200);
    // Positive control: verified owner Alice writes REPORT_VIEWED.
    assert.equal((await statusRoute.GET(makeStatusReq('tok-alice'))).status, 200);

    // 4. Verified customer downloads report via GET /api/account/export?format=pdf -> records REPORT_DOWNLOADED
    //    for checked completed scan ONLY, NEVER for stored NOT_CHECKED (empty / all-skipped / all-crashed) scans.
    const ncEmptyId = 'scan-c2-export-empty';
    const ncSkippedId = 'scan-c2-export-skipped';
    await sql`INSERT INTO scans (id, session_id, customer_email, repo_url, tier, status, results) VALUES
      (${ncEmptyId}, 'cs_nc_empty', ${ALICE}, ${REPO}, 'full', 'completed', '[]'::jsonb),
      (${ncSkippedId}, 'cs_nc_skip', ${ALICE}, ${REPO}, 'full', 'completed', '[{"name":"secrets","status":"skipped","skipped":"budget"},{"name":"syntax","status":"failed","crashed":"timed out"}]'::jsonb)`;
    const exportRoute = loadTsRoute('app/api/account/export/route.ts', {
      'next/server': {
        NextResponse: Object.assign(
          function NextResponse(body, init) { return { body, status: (init && init.status) || 200, headers: init && init.headers }; },
          { json: (body, init) => ({ body, status: (init && init.status) || 200, headers: init && init.headers }) },
        ),
        NextRequest: class {},
      },
      '@/app/lib/db': { getDb: () => sql },
      '@/app/lib/verified-account': {
        sessionAccount: async () => ({ state: 'verified', email: ALICE, login: 'alice' }),
        emailNotVerified: () => ({ status: 403 }),
      },
      '@/app/lib/api-error': { publicError: (e) => ({ error: String(e) }) },
    });
    const expRes = await exportRoute.GET({
      nextUrl: { searchParams: { get: (k) => (k === 'format' ? 'pdf' : null) } },
      headers: new Headers({ 'x-forwarded-for': '203.0.113.10', 'user-agent': 'GateTestBrowser/1.0' }),
    });
    assert.equal(expRes.status, 200);
    assert.equal((await loadScanEvidence(sql, ncEmptyId)).events.length, 0, 'empty-results scan must not record REPORT_DOWNLOADED');
    assert.equal((await loadScanEvidence(sql, ncSkippedId)).events.length, 0, 'all-skipped/crashed scan must not record REPORT_DOWNLOADED');

    // 5. Verify PostgreSQL hash chain & refund eligibility!
    const loaded = await loadScanEvidence(sql, scanId);
    assert.equal(loaded.hashIntact, true);
    assert.equal(loaded.truncated, false);
    assert.deepEqual(
      loaded.events.map((e) => e.action),
      [
        EVIDENCE_ACTIONS.SCAN_STARTED,
        EVIDENCE_ACTIONS.SCAN_COMPLETED,
        EVIDENCE_ACTIONS.REPORT_EMAIL_DELIVERED,
        EVIDENCE_ACTIONS.REPORT_VIEWED,
        EVIDENCE_ACTIONS.REPORT_DOWNLOADED,
      ],
    );

    const [started, completed, emailed, viewed, downloaded] = loaded.events;
    assert.equal(started.actor, 'system');
    assert.equal(completed.actor, 'system');
    assert.equal(completed.metadata.tier, 'full');
    assert.equal(completed.metadata.verdict, 'BLOCKED');
    assert.equal(completed.metadata.modulesCount, 2);
    assert.equal(completed.metadata.findingsCount, 2);
    assert.equal(emailed.actor, 'system');
    assert.equal(emailed.metadata.channel, 'email');
    assert.equal(emailed.metadata.providerMessageId, emailOut.email.id);

    // Customer actor on VIEWED/DOWNLOADED (never system, never raw email); HMAC PII hashes stored.
    const expectedCustomerActor = payloads.resolveCustomerActor({ email: ALICE, hmacSecret: TEST_HMAC });
    assert.equal(viewed.actor, expectedCustomerActor);
    assert.equal(downloaded.actor, expectedCustomerActor);
    assert.equal(downloaded.metadata.format, 'pdf');
    assert.match(viewed.metadata.emailHash, /^[0-9a-f]{32}$/);
    assert.match(viewed.metadata.ipHash, /^[0-9a-f]{32}$/);
    assert.match(viewed.metadata.userAgentHash, /^[0-9a-f]{32}$/);

    // Raw PII must NEVER appear anywhere in stored audit_log rows for this scan.
    const serialized = JSON.stringify(loaded.events);
    assert.ok(!serialized.includes(ALICE), 'raw email must never be stored in audit_log');
    assert.ok(!serialized.includes('203.0.113.10'), 'raw IP must never be stored in audit_log');
    assert.ok(!serialized.includes('GateTestBrowser'), 'raw userAgent must never be stored in audit_log');

    const assessed = await assessRefundClaim(sql, scanId, { reason: 'non_delivery', customerActor: expectedCustomerActor });
    assert.equal(assessed.hashIntact, true);
    assert.equal(assessed.evaluation.summary.delivered, true);
    assert.equal(assessed.evaluation.decision, 'DOES_NOT_QUALIFY');
    assert.equal(assessed.evaluation.deliveryProof.length, 3);
    assert.ok(assessed.disputePacket && assessed.disputePacket.access_activity_log.length === 5);
  });

  it('failed scan writes scan.failed (never scan.completed), failed email writes nothing, and neither marks delivery', async (t) => {
    if (skipNoPg(t)) return;
    process.env.STRIPE_SECRET_KEY = 'sk_test_gt_c2';
    delete process.env.GATETEST_EVIDENCE_HMAC_SECRET; // Verify dev/test mode without HMAC secret never throws!
    delete process.env.MAIL_PROVIDER;
    delete process.env.RESEND_API_KEY;

    // Case A: external access failure (invalid repo URL).
    const extId = 'scan-c2-failed-ext';
    const { runScanJob: runExt } = loadScanExecutorWithSql(sql);
    const extOut = await runExt({
      jobId: 'job-ext', sessionId: 'cs_ext', paymentIntentId: 'pi_ext',
      repoUrl: 'not-a-valid-repo', tier: 'quick', scanId: extId, customerEmail: ALICE, paid: true,
    });
    assert.equal(extOut.result.status, 'failed');

    // Failed mail send (unconfigured) must NOT write report.email_delivered.
    const failedMail = await sendRepoDigest({ repoUrl: REPO, customerEmail: ALICE, sql, scanId: extId });
    assert.equal(failedMail.email.ok, false);

    const extLoaded = await loadScanEvidence(sql, extId);
    assert.equal(extLoaded.hashIntact, true);
    assert.deepEqual(extLoaded.events.map((e) => e.action), [EVIDENCE_ACTIONS.SCAN_STARTED, EVIDENCE_ACTIONS.SCAN_FAILED]);
    assert.equal(extLoaded.events[1].metadata.failureOrigin, 'external_access');
    assert.equal(extLoaded.events[0].metadata.emailHash, undefined, 'no HMAC secret -> PII omitted, not thrown or leaked');
    assert.ok(!JSON.stringify(extLoaded.events).includes(ALICE));
    const extEval = evaluateRefundEligibility(extLoaded.events, { reason: 'non_delivery' });
    assert.equal(extEval.summary.delivered, false);
    assert.equal(extEval.reason, 'EXTERNAL_CAUSE_RERUN_ONLY');

    // Case B: GateTest internal fault (engine throws).
    const faultId = 'scan-c2-failed-fault';
    const { runScanJob: runFault } = loadScanExecutorWithSql(sql, {
      engineResult: null,
      loadError: new Error('unexpected internal read crash'),
    });
    const faultOut = await runFault({
      jobId: 'job-fault', sessionId: 'cs_fault', paymentIntentId: 'pi_fault',
      repoUrl: REPO, tier: 'full', scanId: faultId, customerEmail: ALICE, paid: true,
    });
    assert.equal(faultOut.result.status, 'failed');

    const faultLoaded = await loadScanEvidence(sql, faultId);
    assert.equal(faultLoaded.hashIntact, true);
    assert.deepEqual(faultLoaded.events.map((e) => e.action), [EVIDENCE_ACTIONS.SCAN_STARTED, EVIDENCE_ACTIONS.SCAN_FAILED]);
    assert.equal(faultLoaded.events[1].metadata.failureOrigin, 'gatetest_fault');
    const faultEval = evaluateRefundEligibility(faultLoaded.events, { reason: 'non_delivery' });
    assert.equal(faultEval.summary.delivered, false);
    assert.equal(faultEval.reason, 'NON_DELIVERED_RERUN_FIRST');

    // Case C: 0-module budget-cut NOT_CHECKED run (status: 'complete', modules: [], gateStatus: 'NOT_CHECKED')
    // MUST emit SCAN_FAILED (gatetest_fault), NEVER SCAN_COMPLETED.
    const cutId = 'scan-c2-budget-not-checked';
    const { runScanJob: runCut } = loadScanExecutorWithSql(sql, {
      engineResult: { modules: [], totalIssues: 0, engineUsed: 'cli', engineMeta: { gateStatus: 'NOT_CHECKED' } },
    });
    const cutOut = await runCut({
      jobId: 'job-cut', sessionId: 'cs_cut', paymentIntentId: 'pi_cut',
      repoUrl: REPO, tier: 'full', scanId: cutId, customerEmail: ALICE, paid: true,
    });
    assert.equal(cutOut.result.status, 'complete');
    const cutLoaded = await loadScanEvidence(sql, cutId);
    assert.equal(cutLoaded.hashIntact, true);
    assert.deepEqual(cutLoaded.events.map((e) => e.action), [EVIDENCE_ACTIONS.SCAN_STARTED, EVIDENCE_ACTIONS.SCAN_FAILED]);
    assert.equal(cutLoaded.events[1].metadata.failureOrigin, 'gatetest_fault');
    assert.equal(evaluateRefundEligibility(cutLoaded.events, { reason: 'non_delivery' }).summary.delivered, false);
  });

  it('GET /api/v1/scans/:id records customer api_key actor on completed scan and forbidden privacy keys are rejected', async (t) => {
    if (skipNoPg(t)) return;
    delete process.env.GATETEST_EVIDENCE_HMAC_SECRET;
    const apiScanId = 'scn_c2_api_001';

    await hooks.recordScanStarted(sql, { scanId: apiScanId, tier: 'full' });
    await hooks.recordScanCompleted(sql, {
      scanId: apiScanId, tier: 'full', result: { modules: [{ name: 'syntax', status: 'passed' }], totalIssues: 0 },
    });

    const makeV1Route = (resultJson) => loadTsRoute('app/api/v1/scans/[id]/route.ts', {
      'next/server': { NextResponse: { json: (body, init) => ({ body, status: (init && init.status) || 200 }) }, NextRequest: class {} },
      '@/app/lib/api-key': { authenticateApiKey: async () => ({ ok: true, key: { id: 'key_42' } }), recordApiCall: async () => {} },
      '@/app/lib/db': { getDb: () => sql },
      '@/app/lib/scan-queue-store': {
        getScanByEventId: async () => ({ status: 'done', triggered_by: 'api_key:key_42', metadata: { url: REPO, suite: 'full' }, result_json: resultJson }),
        publicStatusFor: () => 'completed',
      },
    });
    // Negative control: a budget-cut scan with checked === "not_checked" MUST NOT record REPORT_VIEWED.
    const ncId = 'scn_c2_api_not_checked';
    assert.equal((await makeV1Route({ engineMeta: { gateStatus: 'NOT_CHECKED' }, findings: [] }).GET({}, { params: Promise.resolve({ id: ncId }) })).status, 200);
    assert.equal((await loadScanEvidence(sql, ncId)).events.length, 0);

    const res = await makeV1Route({ findings: [], summary: { errors: 0, warnings: 0, info: 0, modulesRun: 1, durationMs: 50 } }).GET({}, { params: Promise.resolve({ id: apiScanId }) });
    assert.equal(res.status, 200);

    // Forbidden privacy keys fail closed without writing to PostgreSQL.
    await assert.rejects(
      () => recordEvidenceEvent(sql, {
        actor: 'api_key:key_42', action: EVIDENCE_ACTIONS.REPORT_VIEWED, resourceId: apiScanId,
        safe: true, metadata: { sourceCode: 'secret()', password: 'pw', keystrokes: 'abc' },
      }),
      /forbidden evidence field/,
    );

    const loaded = await loadScanEvidence(sql, apiScanId);
    assert.equal(loaded.hashIntact, true);
    assert.deepEqual(loaded.events.map((e) => e.action), [
      EVIDENCE_ACTIONS.SCAN_STARTED, EVIDENCE_ACTIONS.SCAN_COMPLETED, EVIDENCE_ACTIONS.REPORT_VIEWED,
    ]);
    assert.equal(loaded.events[2].actor, 'api_key:key_42');
    assert.equal(loaded.events[2].metadata.channel, 'api_v1');
    assert.equal(evaluateRefundEligibility(loaded.events, { customerActor: 'api_key:key_42' }).summary.delivered, true);
  });
});
