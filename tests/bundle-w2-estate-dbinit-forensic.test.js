'use strict';

/**
 * Bundle W2 Control-Pair Verification:
 *   1. GT-F.240 — ADR-027 daily estate full scan intake, 26h platform-status freshness, verdict submit wiring
 *   2. GT-4.3   — Stage 4 /api/db/init inline DDL retirement + migration runner delegation + DDL sprawl guard
 *   3. GT-F.104 — Forensic second-opinion & /api/scan/ci-fix spend + raw-secret guard wiring
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const { loadTsRoute, ROOT } = require('./helpers/load-ts-route');
const { loadHealthReader } = require('./helpers/platform-health-reader');
const { buildProvenance, signProvenance, packClaimDigests, REPORT_CLAIM_FIELDS } = require('../src/core/report-provenance');
const { MAX_REPORT_BYTES, SUBMIT_FAILURE_EXIT_CODE } = require('../src/core/estate-daily-intake');
const { auditInlineDdlSprawl } = require('../src/core/schema-migration-runner');
const { DDL_ALLOW_LIST, CONVERTED_STORES } = require('./helpers/ddl-extract');
const intakeStore = require('../website/app/lib/estate-intake-store');
const verdictCli = require('../scripts/ops/daily-full-scan-verdict');
const { buildForensicRepoReport, requestGuardedSecondOpinion } = require('../website/app/lib/forensic-repo-report');

const SIGNING_KEY = 'estate-test-signing-key-0123456789abcdef'; // merjax:allow-secret (deliberate unit-test fixture key)
const COMMIT_SHA = 'a'.repeat(40);
const NOW_ISO = new Date().toISOString();

function makeSignedFullReport({ suite = 'full', gateStatus = 'PASSED', commit = COMMIT_SHA, timestamp = NOW_ISO, capped = false, signed = true, signingKey = SIGNING_KEY } = {}) {
  const results = [{ module: 'security', status: 'passed', checks: [] }];
  const summary = {
    suite, timestamp, gateStatus, results, deferred: [], notChecked: [], skippedNotChecked: [], notCheckedModules: [],
    reportOnly: false, nothingChecked: false, budgetLimited: false, interrupted: null, diffOnly: false,
    coverage: capped ? { capped: true, filesRead: 10, filesTotal: 20 } : { capped: false, filesRead: 10, filesTotal: 10, filesExcluded: 0 },
    git: { commit },
  };
  const provenance = buildProvenance(summary, { env: { GATETEST_BUILD_COMMIT: COMMIT_SHA } });
  const report = {
    schemaVersion: 1,
    gatetest: { version: provenance.engine.version, timestamp: provenance.timestamp, gateStatus: provenance.gateStatus },
    summary: {
      duration: 10, modules: { total: 1, passed: 1, failed: 0, skipped: 0, notLoaded: 0 },
      checks: { total: 1, passed: 1, failed: 0, blockingErrors: 0 }, blockingFolds: [], modelVerdictsBlock: false,
      nothingChecked: false, deferred: [], budgetLimited: false, budget: { seconds: null, intended: 1, ran: 1, deferredCount: 0, deferred: [] },
      interrupted: null, config: { ignoredKeys: [] }, rootCause: null, standing: null, enforcing: true, reportOnlyUntil: null,
      flake: null, ignoreWarnings: [], ignoreNotJudged: [], ignoreFile: null, trust: null, notChecked: [], skippedNotChecked: [], fileSizeLimit: null,
    },
    results, failures: [], findings: [], findingSummary: { total: 0, blocking: 0 }, overrides: [], flaky: [], deprecated: [],
  };
  provenance.artifacts = { reportClaims: packClaimDigests(report, REPORT_CLAIM_FIELDS) };
  report.provenance = provenance;
  report.signature = signed ? signProvenance(provenance, signingKey) : { algorithm: null, keyId: null, signature: null, unsigned: 'no key' };
  return report;
}

function makeFakeEstateSql(initialRows = []) {
  const rows = [...initialRows];
  let nextId = rows.length + 1;
  const sql = async (strings, ...values) => {
    const text = strings.join('?');
    if (/SELECT id\s+FROM estate_scan_runs/i.test(text)) {
      const [source, repo, sha, engineVersion] = values;
      return rows.filter((r) => r.source === source && r.repo.toLowerCase() === repo && r.sha === sha && ((r.detail && r.detail.engineVersion) || '') === engineVersion).map((r) => ({ id: r.id }));
    }
    if (/INSERT INTO estate_scan_runs/i.test(text)) {
      const [source, platform, repo, sha, findingsTotal, detailJson, createdAt] = values;
      const row = { id: nextId++, source, platform, repo, sha, state: 'ok', complete: true, findings_total: findingsTotal, detail: JSON.parse(detailJson), created_at: createdAt };
      rows.push(row);
      return [{ id: row.id }];
    }
    if (/SELECT DISTINCT ON/i.test(text)) {
      const [source] = values;
      const latest = new Map();
      for (const r of rows) {
        if (r.source !== source || !r.complete) continue;
        const key = r.repo.toLowerCase();
        const prev = latest.get(key);
        if (!prev || Date.parse(r.created_at) >= Date.parse(prev.created_at)) latest.set(key, r);
      }
      return [...latest.values()];
    }
    return [];
  };
  return { sql, rows };
}

describe('W2-1 GT-F.240: estate intake route, 26h platform-status freshness, and verdict CLI', () => {
  const ENV_KEYS = ['GATETEST_ESTATE_INTAKE_TOKENS', 'GATETEST_ESTATE_SUBMIT_TOKEN', 'GATETEST_ESTATE_SUBMIT_REPO', 'GATETEST_REPORT_SIGNING_KEY'];
  const savedEnv = {};

  beforeEach(() => { for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; } });
  afterEach(() => { for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; } });

  const loadIntakeRoute = (sql, auditEvents = []) => loadTsRoute('app/api/estate/intake/route.ts', {
    'next/server': { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200, headers: init.headers || {} }) } },
    '@/app/lib/db': { getDb: () => { if (!sql) throw new Error('no db'); return sql; } },
    '@/app/lib/audit-log-store': { recordEventIfConfigured: async (ev) => { auditEvents.push(ev); return { id: 1 }; } },
  });

  function makeReq({ token = 'gtes_valid_token', repo = 'ccantynz/gatetest', commit = COMMIT_SHA, rawBody, contentLength } = {}) {
    const hdrs = new Map();
    if (token) hdrs.set('authorization', `Bearer ${token}`);
    if (repo) hdrs.set('x-gatetest-repo', repo);
    if (commit) hdrs.set('x-gatetest-commit', commit);
    if (contentLength !== undefined) hdrs.set('content-length', String(contentLength));
    return { headers: { get: (k) => hdrs.get(String(k).toLowerCase()) ?? null }, text: async () => rawBody };
  }

  it('control pair: accepts signed full report, deduplicates retries, and refuses wrong tenant / unsigned / unconfigured / db-down', async () => {
    const { sql, rows } = makeFakeEstateSql();
    const audits = [];
    const route = loadIntakeRoute(sql, audits);

    const uncfg = await route.POST(makeReq({ rawBody: JSON.stringify(makeSignedFullReport()) }));
    assert.equal(uncfg.status, 503);
    assert.equal(uncfg.body.status, 'not_checked');
    assert.equal(uncfg.body.code, 'intake_not_configured');

    process.env.GATETEST_ESTATE_INTAKE_TOKENS = JSON.stringify([{ token: 'gtes_valid_token', repo: 'ccantynz/gatetest', signingKey: SIGNING_KEY }]);

    assert.equal((await route.POST(makeReq({ token: 'gtes_wrong', rawBody: '{}' }))).status, 401);

    const crossTenant = await route.POST(makeReq({ repo: 'ccantynz/tallrig', rawBody: JSON.stringify(makeSignedFullReport()) }));
    assert.equal(crossTenant.status, 403);
    assert.equal(crossTenant.body.code, 'repo-not-in-scope');
    assert.equal(audits.length, 1);

    assert.equal((await route.POST(makeReq({ rawBody: JSON.stringify(makeSignedFullReport({ signed: false })) }))).body.code, 'unsigned');
    assert.equal((await route.POST(makeReq({ rawBody: JSON.stringify(makeSignedFullReport({ capped: true })) }))).body.code, 'not-full');
    assert.equal((await route.POST(makeReq({ rawBody: '{}', contentLength: MAX_REPORT_BYTES + 1 }))).status, 413);

    const validRaw = JSON.stringify(makeSignedFullReport());
    const accepted = await route.POST(makeReq({ rawBody: validRaw }));
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.accepted, true);
    assert.equal(accepted.body.duplicate, false);
    assert.equal(rows.length, 1);

    const dup = await route.POST(makeReq({ rawBody: validRaw }));
    assert.equal(dup.status, 200);
    assert.equal(dup.body.duplicate, true);
    assert.equal(rows.length, 1);

    const dbDown = await loadIntakeRoute(null).POST(makeReq({ rawBody: validRaw }));
    assert.equal(dbDown.status, 503);
    assert.equal(dbDown.body.status, 'not_checked');
    assert.equal(dbDown.body.code, 'intake_store_unavailable');
  });

  it('control pair: platform-status exposes 26h estate freshness as green, red (stale), and not_checked (unreadable)', async () => {
    const READING = (s) => ({ status: s, latencyMs: 1, reason: 'x' });
    const runStatus = (freshnessResult) => loadTsRoute('app/api/platform-status/route.ts', {
      'next/server': { NextResponse: { json: (body, init) => ({ body, init }) } },
      '../../../../src/core/deploy-lag': { readDeployLag: async () => ({ state: 'ok', live: COMMIT_SHA, main: COMMIT_SHA, behind_minutes: 0 }) },
      '@/app/lib/platform-siblings': { siblingUrlMap: () => ({}) },
      '@/app/lib/db': { getDb: () => ({}) },
      '@/app/lib/tallrig-push-event-store': { lastTallrigDeploy: () => null },
      '@/app/lib/pull-deploy-status': { readLastPullDeploy: () => ({ result: 'up-to-date' }) },
      '@/app/lib/engine-build': { buildStamp: () => ({ version: '1.63.0', commit: COMMIT_SHA, builtAt: NOW_ISO }) },
      '@/app/lib/db-health': { readOldestTransactionAge: async () => ({ checked: true }) },
      '@/app/lib/migrate/status': { readSchemaStatus: async () => ({ status: 'current' }) },
      '@/app/lib/migrate/adapter': { fromSql: () => ({}) },
      '@/app/lib/control/migrate': { readConsoleSchemaStatus: async () => ({ status: 'current' }) },
      '@/app/lib/platform-health-read': loadHealthReader({ required: { db: READING('ok'), queue: READING('ok'), ai: READING('ok') }, backups: { status: 'ok' } }),
      '@/app/lib/estate-intake-store': { ESTATE_FRESH_HOURS: 26, readEstateFreshness: async () => freshnessResult },
    }).GET();

    const nowMs = Date.parse('2026-12-06T22:00:00Z');
    const freshSql = makeFakeEstateSql([{ id: 1, source: 'daily-intake', repo: 'ccantynz/gatetest', sha: COMMIT_SHA, complete: true, findings_total: 0, detail: { acceptedAt: '2026-12-06T20:00:00Z' }, created_at: '2026-12-06T20:00:00Z' }]).sql;
    const staleSql = makeFakeEstateSql([{ id: 1, source: 'daily-intake', repo: 'ccantynz/gatetest', sha: COMMIT_SHA, complete: true, findings_total: 0, detail: { acceptedAt: '2026-12-05T10:00:00Z' }, created_at: '2026-12-05T10:00:00Z' }]).sql;

    const green = await intakeStore.readEstateFreshness({ sql: freshSql, expectedRepos: ['ccantynz/gatetest'], now: nowMs });
    const red = await intakeStore.readEstateFreshness({ sql: staleSql, expectedRepos: ['ccantynz/gatetest'], now: nowMs });
    const notChecked = await intakeStore.readEstateFreshness({ sql: null, expectedRepos: ['ccantynz/gatetest'], now: nowMs });

    assert.equal((await runStatus(green)).body.estate.status, 'green');
    assert.equal((await runStatus(red)).body.estate.status, 'red');
    assert.deepEqual((await runStatus(red)).body.estate.staleRepos, ['ccantynz/gatetest']);
    assert.equal((await runStatus(notChecked)).body.estate.status, 'not_checked');
  });

  it('control pair: daily-full-scan-verdict validates intake submission, freshness, and redacted exit-4 submit failures', async () => {
    const signed = makeSignedFullReport();
    const baseFacts = {
      sha: COMMIT_SHA, scanExit: 0, verifyExit: 0, filesTotal: '100',
      banner: verdictCli.parseBanner('[GateTest] Scanning 100 files in 1 package across 92 modules (100 in scope) · suite full'),
      report: { counts: { blocking: 0 }, notChecked: [], notCheckedModules: [], coverage: null },
      signed,
    };

    const okVerdict = verdictCli.judge({
      ...baseFacts,
      estateSubmission: { repo: 'ccantynz/gatetest', tokenRepo: 'ccantynz/gatetest', signingKey: SIGNING_KEY, commitSha: COMMIT_SHA, now: Date.parse(NOW_ISO) },
      estateFreshness: { expectedRepos: ['ccantynz/gatetest'], latestByRepo: { 'ccantynz/gatetest': { acceptedAt: NOW_ISO, commitSha: COMMIT_SHA } }, now: Date.parse(NOW_ISO) },
    });
    assert.deepEqual(okVerdict.red, []);

    const badVerdict = verdictCli.judge({
      ...baseFacts,
      submitError: 'failed with Bearer gtes_secret_token_999',
      estateFreshness: { expectedRepos: ['ccantynz/gatetest'], latestByRepo: {}, now: Date.parse(NOW_ISO) },
    });
    assert.ok(badVerdict.red.some((r) => /SUBMIT: NOT SENT/.test(r) && !r.includes('gtes_secret_token_999')));
    assert.ok(badVerdict.red.some((r) => /estate freshness red/.test(r)));

    let fetchCalls = 0;
    const refused = await verdictCli.submitSignedReport({
      signed: makeSignedFullReport({ signed: false }), intakeUrl: 'https://gatetest.io/api/estate/intake',
      token: 'gtes_tok', repo: 'ccantynz/gatetest', signingKey: SIGNING_KEY,
      fetchFn: async () => { fetchCalls += 1; return { ok: true, status: 200, json: async () => ({ accepted: true }) }; },
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.exitCode, SUBMIT_FAILURE_EXIT_CODE);
    assert.equal(fetchCalls, 0);

    const sent = await verdictCli.submitSignedReport({
      signed, intakeUrl: 'https://gatetest.io/api/estate/intake', token: 'gtes_tok',
      repo: 'ccantynz/gatetest', commitSha: COMMIT_SHA, signingKey: SIGNING_KEY,
      fetchFn: async () => { fetchCalls += 1; return { ok: true, status: 200, json: async () => ({ ok: true, accepted: true, duplicate: false, id: 42 }) }; },
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.exitCode, 0);
    assert.equal(fetchCalls, 1);
  });
});

describe('W2-2 GT-4.3 stage 4: /api/db/init delegates to migration runner with zero inline DDL', () => {
  it('static guard: db/init and control/migrate-core left DDL_ALLOW_LIST (size 0) and pass auditInlineDdlSprawl', () => {
    assert.equal(DDL_ALLOW_LIST.length, 0);
    assert.ok(!DDL_ALLOW_LIST.includes('website/app/api/db/init/route.ts'));
    assert.ok(Object.prototype.hasOwnProperty.call(CONVERTED_STORES, 'website/app/api/db/init/route.ts'));
    const src = fs.readFileSync(path.join(ROOT, 'website/app/api/db/init/route.ts'), 'utf8');
    const audit = auditInlineDdlSprawl([{ path: 'website/app/api/db/init/route.ts', content: src }]);
    assert.equal(audit.status, 'PASSED');
    assert.deepEqual(audit.sprawlSites, []);
  });

  it('runtime control pair: delegates to runMigrations, seeds queue/auth on applied, and answers 503 not_checked on drift', async () => {
    const calls = [];
    const loadInit = (migrationOutcome) => loadTsRoute('app/api/db/init/route.ts', {
      'next/server': { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) } },
      '@/app/lib/admin-guard': { requireAdminRouteAsync: async () => null },
      '../../../lib/db': { getDb: () => ({ query: async () => [] }) },
      '@/app/lib/migrate/runner': { runMigrations: async (_adapter, dir) => { calls.push(`migrate:${path.basename(dir)}`); return migrationOutcome; } },
      '@/app/lib/migrate/adapter': { fromSql: (sql) => sql },
      '@/app/lib/migrate/status': { schemaDir: () => path.join(ROOT, 'website/migrations/schema') },
      '@/app/lib/scan-queue-store': { ensureScanQueueTable: async () => { calls.push('queue'); } },
      '@/app/lib/password-auth-store': { ensureSchema: async () => { calls.push('auth'); } },
    });

    const okRes = await loadInit({ status: 'applied', applied: ['0001_baseline'], current: true, notChecked: [] }).POST({});
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.ok, true);
    assert.deepEqual(calls, ['migrate:schema', 'queue', 'auth']);

    calls.length = 0;
    const blockedRes = await loadInit({ status: 'not_checked', applied: [], current: false, code: 'checksum_drift', notChecked: ['drift'] }).POST({});
    assert.equal(blockedRes.status, 503);
    assert.equal(blockedRes.body.state, 'not_checked');
    assert.equal(blockedRes.body.code, 'checksum_drift');
    assert.deepEqual(calls, ['migrate:schema']);
  });
});

describe('W2-3 GT-F.104: forensic second-opinion & ci-fix spend + raw-secret guards', () => {
  const DIAGNOSIS = 'EXPLANATION: Unsanitised SQL identifier.\nROOT_CAUSE: Raw tenant id.\nRECOMMENDATION: Escape identifier.\nPLATFORM_NOTES:\nPostgres: quote_ident';
  const SUMMARY = 'HEADLINE: One critical issue.\n\nPOSTURE:\n- Risky.\n\nTOP_3_ACTIONS:\n1. Fix SQL.\n\nWORKING_WELL:\n- Tests.\n\nRECOMMENDED_NEXT:\n- Re-scan.';
  const fakeClaude = async (p) => (/HEADLINE|executive|CTO/i.test(p) ? SUMMARY : DIAGNOSIS);

  it('control pair: forensic-repo-report meters eligible second opinion, blocks exhausted budget & raw secrets, and releases on error', async () => {
    const ledger = [];
    const released = [];
    const findings = [{ id: 'f-1', detail: 'SQL injection in db.ts:10', module: 'security', severity: 'error' }];

    const okReport = await buildForensicRepoReport({
      findings, hostname: 'o/r', askClaude: fakeClaude,
      secondOpinion: {
        enabled: true, provider: 'openai', model: 'gpt-4o-mini', allowedProviders: ['openai'],
        estimatedCents: 5, budgetSnapshot: { remainingCents: 50 },
        reserveFn: async () => ({ allowed: true, reservationId: 'res-1' }),
        settleFn: async () => ({ settled: true }),
        releaseFn: async (r) => { released.push(r); },
        recordUsageFn: async (u) => { ledger.push(u); return { id: 1 }; },
        callModelFn: async () => ({ verdict: 'confirmed', tokensIn: 200, tokensOut: 100, actualCents: 4 }),
      },
    });
    assert.equal(okReport.ok, true);
    assert.equal(okReport.secondOpinion.status, 'PASSED');
    assert.equal(ledger.length, 1);
    assert.match(okReport.markdown, /## Second-Opinion Verification/);

    let calledOnExhausted = false;
    const exhausted = await buildForensicRepoReport({
      findings, hostname: 'o/r', askClaude: fakeClaude,
      secondOpinion: {
        enabled: true, provider: 'openai', model: 'gpt-4o-mini', allowedProviders: ['openai'],
        estimatedCents: 10, budgetSnapshot: { remainingCents: 2 },
        callModelFn: async () => { calledOnExhausted = true; return {}; },
      },
    });
    assert.equal(exhausted.secondOpinion.status, 'BLOCKED');
    assert.equal(calledOnExhausted, false);

    let calledOnSecret = false;
    const secretRes = await requestGuardedSecondOpinion({
      finding: { id: 'f-sec', detail: 'leaked key sk_live_1234567890abcdef' }, prompt: 'Inspect finding',
      provider: 'openai', model: 'gpt-4o-mini', allowedProviders: ['openai'], estimatedCents: 5,
      reserveFn: async () => ({ allowed: true, reservationId: 'res-sec' }),
      settleFn: async () => ({}), releaseFn: async (r) => { released.push(r); }, recordUsageFn: async () => ({}),
      callModelFn: async () => { calledOnSecret = true; return {}; },
    });
    assert.equal(secretRes.status, 'BLOCKED');
    assert.equal(secretRes.reason, 'raw_secret_in_prompt');
    assert.equal(calledOnSecret, false);
    assert.equal(released.length, 1);
  });

  it('control pair: /api/scan/ci-fix blocks projected spend overrun & raw secrets in metadata before GitHub dispatch', async () => {
    const ts = require(path.join(ROOT, 'website', 'node_modules', 'typescript', 'lib', 'typescript.js'));
    const routeFile = path.join(ROOT, 'website', 'app', 'api', 'scan', 'ci-fix', 'route.ts');

    function loadCiFix({ spendCheck, recordedSpend, audits }) {
      const { outputText } = ts.transpileModule(fs.readFileSync(routeFile, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
        fileName: routeFile,
      });
      const m = new Module(routeFile, module);
      m.filename = routeFile;
      m.paths = Module._nodeModulePaths(path.dirname(routeFile));
      const realRequire = m.require.bind(m);
      m.require = (id) => {
        if (id === 'next/server') return { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) } };
        if (/server-spend-guard$/.test(id)) {
          return {
            checkServerSpend: async () => spendCheck,
            recordServerSpend: async (row) => { recordedSpend.push(row); return { recorded: true }; },
            describeNotChecked: () => ({ code: 'daily_budget_reached', message: 'not checked: daily AI budget reached' }),
          };
        }
        if (/audit-log-store$/.test(id)) return { recordEventIfConfigured: async (ev) => { audits.push(ev); return { id: 1 }; } };
        return realRequire(id);
      };
      m._compile(outputText, routeFile);
      return m.exports;
    }

    const saved = { CRON_SECRET: process.env.CRON_SECRET, GATETEST_GITHUB_TOKEN: process.env.GATETEST_GITHUB_TOKEN };
    const realFetch = global.fetch;
    let fetches = 0;
    process.env.CRON_SECRET = 'cron-secret';
    process.env.GATETEST_GITHUB_TOKEN = 'op-tok';
    global.fetch = async () => { fetches += 1; return { status: 204, text: async () => '' }; };

    try {
      const reqOf = (workflowName) => ({
        headers: { get: (k) => (k.toLowerCase() === 'authorization' ? 'Bearer cron-secret' : null) },
        json: async () => ({ repository: 'cust/repo', runId: 99, headSha: COMMIT_SHA, headBranch: 'main', workflowName }),
      });

      const spent1 = []; const audits1 = [];
      const r1 = await loadCiFix({ spendCheck: { allowed: true, spentMicros: 999_000, ceilingMicros: 1_000_000, reason: 'ok' }, recordedSpend: spent1, audits: audits1 }).POST(reqOf('Build & Test'));
      assert.equal(r1.status, 503);
      assert.equal(r1.body.reason, 'daily_budget_reached');
      assert.equal(fetches, 0);
      assert.equal(spent1.length, 0);
      assert.equal(audits1.length, 1);

      const spent2 = []; const audits2 = [];
      const r2 = await loadCiFix({ spendCheck: { allowed: true, spentMicros: 0, ceilingMicros: 100_000_000, reason: 'ok' }, recordedSpend: spent2, audits: audits2 }).POST(reqOf('CI ghp_abcdefghijklmnopqrstuvwxyz123456'));
      assert.equal(r2.status, 422);
      assert.equal(r2.body.reason, 'raw_secret_in_prompt');
      assert.equal(fetches, 0);
      assert.equal(spent2.length, 0);
      assert.equal(audits2.length, 1);

      const spent3 = []; const audits3 = [];
      const r3 = await loadCiFix({ spendCheck: { allowed: true, spentMicros: 0, ceilingMicros: 100_000_000, reason: 'ok' }, recordedSpend: spent3, audits: audits3 }).POST(reqOf('Build & Test'));
      assert.equal(r3.status, 200);
      assert.equal(r3.body.ok, true);
      assert.equal(fetches, 1);
      assert.equal(spent3.length, 1);
      assert.equal(audits3.length, 0);
    } finally {
      global.fetch = realFetch;
      if (saved.CRON_SECRET === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = saved.CRON_SECRET;
      if (saved.GATETEST_GITHUB_TOKEN === undefined) delete process.env.GATETEST_GITHUB_TOKEN; else process.env.GATETEST_GITHUB_TOKEN = saved.GATETEST_GITHUB_TOKEN;
    }
  });
});
