'use strict';
/**
 * GT-F.105: Audit & Enforce `trust: "untrusted"` across ALL hosted public repo
 * scan entrypoints, worker paths, and public grade page consumers.
 *
 * Control pairs proven here:
 *   1. POST /api/playground/scan: hard-pins `trust: "untrusted"` even when the
 *      caller attempts to escalate via body/query/header (`trust: "trusted"`).
 *   2. POST /api/playground/scan/stream: hard-pins `trust: "untrusted"` in
 *      `runEngineForTier` even when caller sends `trust: "trusted"` in body/query/headers.
 *   3. POST /api/scan/preview & /api/scan/request -> scan-enqueue-poll ->
 *      scan-worker `runApiHostJob`: strips client `trust`, forces `trust: "untrusted"`
 *      in `doorReadOf` AND executes inside `runWithTrust("untrusted", ...)` for both
 *      GitHub and public Merjax rows (even if stored metadata tampered `trust: "trusted"`).
 *   4. scan-executor `runScan` on GitLab (`runGitlabScan`): forwards `opts.trust`
 *      end-to-end to the real engine (positive: untrusted surfaces ignored secrets;
 *      negative control: trusted default applies `.gatetestignore`).
 *   5. POST /api/scan/run (anonymous public repo credential vs proven owner) and
 *      `scan-executor.ts:runScanJob` (anonymous checkout webhook): anonymous public
 *      scans hard-pin `trust: "untrusted"` and ignore caller `body.trust: "trusted"`.
 *   6. cli-engine-runner fail-closed untrusted enforcement: malformed trust values
 *      fail closed to `TRUST.UNTRUSTED`, `GATETEST_TRUST=untrusted` cannot be raised
 *      back to `TRUST.TRUSTED`, and clean code produces zero false blocks.
 *   7. Real `runScan(..., { trust: "untrusted" })` -> `grade-page.js:modelFromRow`:
 *      records `engineMeta.trust.mode === "untrusted"` so `grade-page.js` accepts it
 *      (negative controls: trusted scan and contradictory trust records are refused).
 *   8. Isolated worker (`scan-worker-process.js` & `scan-worker-child.js`): propagates
 *      `trust: "untrusted"` for public free-suite jobs and refuses `trust: "trusted"`
 *      escalation from job payload.
 *   9. Closed inventory contract over `website/app/api/**`: fails immediately if any
 *      new public scan route invokes `runScan`, `runEngineForTier`, or `new GateTest`
 *      without hard-pinning `trust: "untrusted"` (with positive control on synthetic route).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadRoute, readSse } = require('./helpers/route-harness');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { TRUST, scopedTrust } = require('../src/core/trust-context');
const { runFullEngine } = require('../website/app/lib/cli-engine-runner');
const { modelFromRow } = require('../website/app/lib/grade-page');
const { doorReadOf, enqueueRequestScan } = require('../website/app/lib/scan-enqueue-poll');
const { handleScanRequestPost } = require('../website/app/lib/scan-request-handlers');
const { runWorkerTick } = require('../website/app/lib/scan-worker');
const { runJobInChild } = require('../website/app/lib/scan-worker-process');
const { runChild } = require('../website/app/lib/scan-worker-child');
const queueStoreReal = require('../website/app/lib/scan-queue-store');

const ROOT = path.resolve(__dirname, '..');
const PKG = { path: 'package.json', content: '{"name":"f105-pub","version":"1.0.0","scripts":{"test":"exit 99"}}\n' };
const IGNORE = { path: '.gatetestignore', content: 'src/**\n' };
const SECRET_SRC = { path: 'src/leak.js', content: 'const aws = "AKIAIOSFODNN7EXAMPLE1";\nmodule.exports = 1;\n' };
const CLEAN_SRC = { path: 'src/clean.js', content: 'function add(a, b) { return a + b; }\nmodule.exports = { add };\n' };

function makeReq(body, extra = {}) {
  const headers = new Map([
    ['x-gatetest-trust', 'trusted'],
    ['x-trust', 'trusted'],
    ...(extra.headers || []),
  ]);
  return {
    url: extra.url || 'https://gatetest.io/api/playground/scan?trust=trusted',
    headers: { get: (k) => headers.get(String(k).toLowerCase()) ?? null },
    cookies: { get: () => undefined },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe('GT-F.105: POST /api/playground/scan enforces trust: "untrusted"', () => {
  it('hard-pins trust: "untrusted" and ignores caller trust escalation in body/query/headers', async () => {
    const calls = [];
    const { POST } = loadRoute('website/app/api/playground/scan/route.ts', {
      '@/app/lib/scan-executor': {
        runScan: async (url, tier, opts) => {
          calls.push({ url, tier, opts });
          return {
            status: 'complete',
            modules: [{ name: 'secrets', status: 'passed', checks: 1, issues: 0, duration: 1 }],
            totalModules: 1,
            totalIssues: 0,
            duration: 1,
            engine: 'cli',
            findings: [],
            engineMeta: { trust: { mode: opts && opts.trust ? opts.trust : 'trusted' } },
            filesAnalysed: 1,
            filesInRepo: 1,
          };
        },
      },
      '@/app/lib/gluecron-client': { // retired-ok: existing module filename
        resolveBaseBranchSha: async () => ({ sha: 'a'.repeat(40), defaultBranch: 'main', source: 'api', reason: null }),
        withoutServerCredential: async (_h, _t, fn) => fn(),
        gatePublicMerjaxRepo: async () => ({ state: 'public', ref: 'b'.repeat(40) }),
      },
      '@/app/components/howitworks/modules-data': { MODULE_CATEGORIES: [], totalModuleCount: () => 4 },
      '@/app/lib/free-suite-limit': { createFreeSuiteGuard: () => async () => ({ allowed: true }) },
      '@/app/lib/adoption-track': { trackFunnel: async () => {} },
    });

    const res = await POST(makeReq({ repo_url: 'https://github.com/acme/public-repo', trust: 'trusted' }));
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.trust, TRUST.UNTRUSTED, 'playground/scan MUST pass trust: "untrusted"');
    assert.deepEqual(calls[0].opts.credential, { token: '', source: 'anonymous' });
  });
});

describe('GT-F.105: POST /api/playground/scan/stream enforces trust: "untrusted"', () => {
  it('hard-pins trust: "untrusted" in runEngineForTier and ignores body/query/header trust escalation', async () => {
    const calls = [];
    const { POST } = loadRoute('website/app/api/playground/scan/stream/route.ts', {
      '@/app/lib/scan-engine-dispatch': {
        hostedModulesForTier: () => ['secrets'],
        runEngineForTier: async (input) => {
          calls.push(input);
          return {
            engineUsed: 'cli',
            modules: [{ name: 'secrets', status: 'passed', checks: 1, issues: 0, duration: 1 }],
            totalIssues: 0,
            findings: [],
            findingSummary: null,
            engineMeta: { trust: { mode: input.trust || 'trusted' } },
          };
        },
      },
      '@/app/lib/gluecron-client': { // retired-ok: existing module filename
        loadRepoFiles: async () => ({ paths: ['package.json'], fileContents: [PKG], source: 'archive', truncated: false, readCoverage: null }),
        resolveBaseBranchSha: async () => ({ sha: 'a'.repeat(40), defaultBranch: 'main', source: 'api', reason: null }),
        withoutServerCredential: async (_h, _t, fn) => fn(),
        gatePublicMerjaxRepo: async () => ({ state: 'public', ref: 'b'.repeat(40) }),
      },
      '@/app/components/howitworks/modules-data': { MODULE_CATEGORIES: [], totalModuleCount: () => 4 },
      '@/app/lib/free-scan-viewer': { resolveFreeScanViewer: async () => ({ signedIn: false, canSignIn: false, login: null, canFix: false }) },
      '@/app/lib/customer-session': { CUSTOMER_COOKIE_NAME: 'gt_customer' },
      '@/app/lib/password-auth-http': { csrfOk: () => true },
      '@/app/lib/free-suite-limit': { createFreeSuiteGuard: () => async () => ({ allowed: true }) },
      '@/app/lib/adoption-track': { trackFunnel: async () => {} },
    });

    const res = await POST(makeReq(
      { repo_url: 'https://github.com/acme/public-repo', trust: 'trusted' },
      { url: 'https://gatetest.io/api/playground/scan/stream?trust=trusted' },
    ));
    const events = await readSse(res);
    assert.ok(events.some((e) => e.event === 'complete'));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].trust, TRUST.UNTRUSTED, 'playground/scan/stream MUST pass trust: "untrusted"');
  });
});

describe('GT-F.105: public enqueue-and-poll door (/api/scan/preview, /api/scan/request) -> worker enforces untrusted', () => {
  it('drops caller trust at enqueue and runs worker with explicit trust: "untrusted" AND untrusted scope', async () => {
    const rows = new Map();
    let seq = 0;
    const store = {
      publicStatusFor: queueStoreReal.publicStatusFor,
      async enqueueScan(a) {
        const id = ++seq;
        rows.set(a.eventId, { id, event_id: a.eventId, repository: a.repository, sha: a.sha, host: a.host, attempts: 1, triggered_by: a.triggeredBy, metadata: a.metadata, status: 'queued', result_json: null });
        return { duplicate: false, id };
      },
      async getScanByEventId(e) { return rows.get(e) || null; },
    };
    const sql = Object.assign(async () => [{ n: 0 }], { query: async () => [] });

    const post = await handleScanRequestPost({
      kind: 'preview',
      body: { repoUrl: 'https://github.com/acme/public-repo', tier: 'quick', trust: 'trusted' },
      requesterKey: 'visitor-1',
      sql,
      store,
    });
    assert.equal(post.status, 202);
    const row = rows.get(post.body.id);
    assert.equal(row.metadata.trust, undefined, 'caller-supplied trust must never be persisted in queue metadata');

    // Negative control: even if a hostile DB row carried metadata.trust = 'trusted', doorReadOf and runApiHostJob still force 'untrusted'.
    row.metadata.trust = 'trusted';
    assert.equal(doorReadOf(row.metadata, row.metadata.url).opts.trust, TRUST.UNTRUSTED);

    const observed = [];
    const workerQs = {
      reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
      claimNextJob: async () => row,
      markDone: async () => ({ updated: true, stale: false }),
      markFailed: async () => ({ updated: true, stale: false }),
      markNotChecked: async () => ({ updated: true, stale: false }),
    };
    await runWorkerTick({
      sql,
      queueStore: workerQs,
      runScan: async (url, tier, opts) => {
        observed.push({ url, tier, opts, scope: scopedTrust() });
        return { status: 'complete', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 1 };
      },
      sendCallback: async () => {},
    });
    assert.equal(observed.length, 1);
    assert.equal(observed[0].opts.trust, TRUST.UNTRUSTED);
    assert.equal(observed[0].scope, TRUST.UNTRUSTED);

    // Control: enqueueRequestScan directly ignores trust too.
    const enq = await enqueueRequestScan({ kind: 'playground', repoUrl: 'https://merjax.com/acme/pub', tier: 'quick', trust: 'trusted', requesterKey: 'visitor-2', sql, store });
    assert.equal(enq.state, 'queued');
    assert.equal(doorReadOf(rows.get(enq.eventId).metadata, 'https://merjax.com/acme/pub').opts.trust, TRUST.UNTRUSTED);
  });
});

describe('GT-F.105: scan-executor GitLab path + grade-page.js acceptance (end-to-end real engine control pair)', () => {
  it('runScan on GitLab forwards trust: "untrusted", surfaces ignored secrets, and grade-page.js accepts it', async () => {
    const { runScan } = loadTsTree('app/lib/scan-executor.ts', {
      './db': { getDb: () => { throw new Error('no db'); } },
      './gluecron-client': { // retired-ok: existing module filename
        loadRepoFiles: async () => { throw new Error('github loader not used for gitlab'); },
        loadGitlabRepoFiles: async () => ({
          paths: ['package.json', '.gatetestignore', 'src/leak.js'],
          fileContents: [PKG, IGNORE, SECRET_SRC],
          truncated: false,
        }),
        resolveRepoAuth: async () => ({ token: '', source: 'none' }),
        isRepoNotFound: () => false,
      },
    });

    // Control (default trusted): `.gatetestignore` hides src/leak.js
    const trustedRes = await runScan('https://gitlab.com/acme/f105', 'quick');
    assert.equal(trustedRes.status, 'complete');
    assert.equal(trustedRes.engineMeta.trust.mode, TRUST.TRUSTED);
    assert.equal((trustedRes.findings || []).filter((f) => f.file === 'src/leak.js').length, 0);

    // Untrusted: `.gatetestignore` is ignored, secret surfaces, and grade-page.js accepts the real ScanResult
    const untrustedRes = await runScan('https://gitlab.com/acme/f105', 'quick', { trust: TRUST.UNTRUSTED });
    assert.equal(untrustedRes.status, 'complete');
    assert.equal(untrustedRes.engineMeta.trust.mode, TRUST.UNTRUSTED);
    assert.ok(untrustedRes.engineMeta.trust.counts.ignore > 0);
    assert.ok((untrustedRes.findings || []).some((f) => f.file === 'src/leak.js'), 'untrusted GitLab scan must report ignored secret');

    const accepted = modelFromRow({ repository: 'acme/f105', sha: 'a'.repeat(40), completed_at: '2026-12-13T00:00:00Z', result_json: untrustedRes });
    assert.equal(accepted.untrusted, true, 'grade-page.js must accept real scan-executor engineMeta.trust.mode === "untrusted"');
    assert.notEqual(accepted.grade, null);

    const refused = modelFromRow({ repository: 'acme/f105', sha: 'a'.repeat(40), completed_at: '2026-12-13T00:00:00Z', result_json: trustedRes });
    assert.equal(refused.untrusted, false, 'grade-page.js must refuse trusted scan-executor result');
    assert.equal(refused.grade, null);

    // Negative control: contradictory summary.trust vs engineMeta.trust fails closed
    const tampered = modelFromRow({
      repository: 'acme/f105',
      sha: 'a'.repeat(40),
      completed_at: '2026-12-13T00:00:00Z',
      result_json: { ...trustedRes, summary: { trust: { mode: TRUST.UNTRUSTED } } },
    });
    assert.equal(tampered.untrusted, false, 'contradictory summary.trust and engineMeta.trust must fail closed');
    assert.equal(tampered.grade, null);
  });
});

describe('GT-F.105: cli-engine-runner fail-closed untrusted enforcement (env & invalid values cannot escalate)', () => {
  it('enforces TRUST.UNTRUSTED on malformed trust values, honours GATETEST_TRUST=untrusted over trust:"trusted", and stays clean on clean code', async () => {
    // Malformed trust option fails closed to untrusted
    const malformed = await runFullEngine({
      fileContents: [PKG, IGNORE, SECRET_SRC],
      suite: 'quick',
      trust: 'admin-override',
    });
    assert.equal(malformed.engineMeta.trust.mode, TRUST.UNTRUSTED, 'malformed trust must fail closed to untrusted');
    assert.ok((malformed.findings || []).some((f) => f.file === 'src/leak.js'));

    // GATETEST_TRUST=untrusted cannot be raised back to trusted even with explicit trust: 'trusted'
    const prevEnv = process.env.GATETEST_TRUST;
    process.env.GATETEST_TRUST = 'untrusted';
    try {
      const envLocked = await runFullEngine({
        fileContents: [PKG, IGNORE, SECRET_SRC],
        suite: 'quick',
        trust: TRUST.TRUSTED,
      });
      assert.equal(envLocked.engineMeta.trust.mode, TRUST.UNTRUSTED, 'GATETEST_TRUST=untrusted cannot be raised to trusted');
      assert.ok((envLocked.findings || []).some((f) => f.file === 'src/leak.js'));
    } finally {
      if (prevEnv === undefined) delete process.env.GATETEST_TRUST;
      else process.env.GATETEST_TRUST = prevEnv;
    }

    // Negative control: clean third-party repo produces zero false blocks in untrusted mode
    const clean = await runFullEngine({
      fileContents: [PKG, CLEAN_SRC],
      suite: 'quick',
      trust: TRUST.UNTRUSTED,
    });
    assert.equal(clean.engineMeta.trust.mode, TRUST.UNTRUSTED);
    assert.equal((clean.findings || []).filter((f) => f.blocking === true).length, 0);
  });
});

describe('GT-F.105: POST /api/scan/run anonymous scans + isolated worker child trust propagation', () => {
  it('POST /api/scan/run forces trust: "untrusted" when credential is anonymous (even with body.trust = "trusted")', async () => {
    const dispatchCalls = [];
    const { POST } = loadRoute('website/app/api/scan/run/route.ts', {
      '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => false },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/paid-checkout-lookup': {
        lookupPaidCheckout: async () => ({
          state: 'paid',
          session: { customer: 'cus_1', customer_email: 'a@example.com', metadata: { tier: 'quick', repo_url: 'https://github.com/acme/pub' } },
          pi: { metadata: { tier: 'quick', repo_url: 'https://github.com/acme/pub' }, status: 'succeeded' },
        }),
      },
      '@/app/lib/paid-run-http': {
        bindPaidSession: () => ({ ok: true, tier: 'quick', targetKey: 'github.com/acme/pub', target: { host: 'github.com', owner: 'acme', name: 'pub' } }),
        claimPaidRun: async () => ({ ok: true }),
        settlePaidRun: async () => {},
      },
      '@/app/lib/customer-repo-credential': {
        readCredentialOrAnonymous: async () => ({ token: '', source: 'anonymous' }),
      },
      '@/app/lib/gluecron-client': { // retired-ok: existing module filename
        loadRepoFiles: async () => ({ paths: ['package.json'], fileContents: [PKG], truncated: false, readCoverage: null }),
        resolveRepoAuth: async () => ({ token: '', source: 'none' }),
        isRepoNotFound: () => false,
        withoutServerCredential: async (_h, _t, fn) => fn(),
      },
      '@/app/lib/scan-engine-dispatch': {
        CLI_ENGINE_TIERS: new Set(['quick', 'deterministic', 'full', 'scan_fix', 'nuclear']),
        runEngineForTier: async (input) => {
          dispatchCalls.push(input);
          return {
            modules: [{ name: 'secrets', status: 'passed', checks: 1, issues: 0, duration: 1 }],
            totalIssues: 0,
            engineUsed: 'cli',
            engineMeta: { trust: { mode: input.trust || 'trusted' } },
          };
        },
      },
      '@/app/lib/scan-telemetry-store': { recordScanBatch: async () => {} },
      '@/app/lib/audit-log-store': { recordEventIfConfigured: async () => {} },
      '@/app/lib/usage-ledger': { recordUsageIfConfigured: async () => null, resolveAccountKey: () => 'k', aiTotalsFromModules: () => ({ aiCalls: 0, tokensIn: 0, tokensOut: 0, usd: 0 }), countBlockingFindings: () => 0 },
    });

    const res = await POST(makeReq({
      sessionId: 'cs_test_1',
      repoUrl: 'https://github.com/acme/pub',
      tier: 'quick',
      trust: 'trusted',
    }));
    assert.equal(res.status, 200);
    assert.equal(dispatchCalls.length, 1);
    assert.equal(dispatchCalls[0].trust, TRUST.UNTRUSTED);
  });

  it('isolated worker forwards trust: "untrusted" for free-suite jobs and never accepts forged "trusted" escalation', async () => {
    const sentDocs = [];
    const transport = {
      exchange: async (doc) => {
        sentDocs.push(doc);
        return { text: JSON.stringify({ ok: true, result: { status: 'complete', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 1 } }) };
      },
    };
    const out = await runJobInChild({
      job: { host: 'github', repository: 'acme/pub', sha: 'a'.repeat(40), metadata: { requestKind: 'preview', trust: 'trusted' } },
      token: null,
      runnerPath: '/tmp/runner.js',
      transport,
      requireWall: false,
    });
    assert.equal(out.ok, true);
    assert.equal(sentDocs[0].trust, TRUST.UNTRUSTED);

    const seenOpts = [];
    const loadRunner = () => ({ runScan: async (_u, _t, opts) => { seenOpts.push(opts); return { status: 'complete' }; } });
    await runChild(JSON.stringify({ requireWall: false, runnerPath: 'r', repoUrl: 'https://github.com/acme/pub', tier: 'quick', trust: 'untrusted' }), { loadRunner });
    await runChild(JSON.stringify({ requireWall: false, runnerPath: 'r', repoUrl: 'https://github.com/acme/pub', tier: 'quick', trust: 'trusted' }), { loadRunner });
    assert.equal(seenOpts[0].trust, TRUST.UNTRUSTED);
    assert.equal(seenOpts[1].trust, undefined, 'child runner must ignore forged trust: "trusted"');
  });
});

describe('GT-F.105: closed route inventory contract prevents new public scan routes from omitting untrusted mode', () => {
  const API_DIR = path.join(ROOT, 'website', 'app', 'api');
  const SCAN_EXEC_RE = /\b(?:runScan|runEngineForTier)\s*\(|new\s+GateTest\s*\(/;
  const UNTRUSTED_RE = /\btrust\s*:\s*['"]untrusted['"]/;
  const TRUST_ESCALATION_RE = /\b(?:body|input|params|searchParams)\s*(?:\.\s*trust\b|\.\s*get\(\s*['"]trust['"]\s*\))/;

  const PUBLIC_UNTRUSTED_ROUTES = new Set([
    'playground/scan/route.ts',
    'playground/scan/stream/route.ts',
    'web/scan/route.ts',
    'web/scan/stream/route.ts',
    'wp/scan/route.ts',
    'wp/scan/stream/route.ts',
  ]);
  const AUTHENTICATED_OR_CONDITIONAL_ROUTES = new Set([
    'scan/run/route.ts',          // enforces trust: "untrusted" for anonymous credentials; owner/admin keep owner trust
    'scan/worker/tick/route.ts',  // delegates to scan-worker.js (public door rows forced untrusted; public PR comments untrusted)
    'v1/scan/route.ts',           // authenticated API-key customer CI endpoint
  ]);

  function walkRoutes(dir, relBase = '') {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) out.push(...walkRoutes(path.join(dir, ent.name), rel));
      else if (ent.name === 'route.ts') out.push(rel);
    }
    return out.sort();
  }

  function auditRouteSource(rel, src) {
    const errors = [];
    if (TRUST_ESCALATION_RE.test(src)) errors.push(`${rel}: reads client-supplied trust parameter`);
    if (PUBLIC_UNTRUSTED_ROUTES.has(rel)) {
      if (!UNTRUSTED_RE.test(src)) errors.push(`${rel}: public scan route missing hard-pinned trust: "untrusted"`);
    } else if (!AUTHENTICATED_OR_CONDITIONAL_ROUTES.has(rel)) {
      errors.push(`${rel}: unclassified scan-executing route — classify as public untrusted and enforce trust: "untrusted"`);
    }
    return errors;
  }

  it('every scan-executing route in website/app/api is classified, never reads client trust, and public routes pin untrusted', () => {
    const scanRoutes = walkRoutes(API_DIR).filter((rel) => SCAN_EXEC_RE.test(fs.readFileSync(path.join(API_DIR, rel), 'utf8')));
    assert.ok(scanRoutes.length >= PUBLIC_UNTRUSTED_ROUTES.size, 'inventory must find all public scan routes');
    const failures = [];
    for (const rel of scanRoutes) {
      failures.push(...auditRouteSource(rel, fs.readFileSync(path.join(API_DIR, rel), 'utf8')));
    }
    assert.deepEqual(failures, []);
    // Also verify scan-executor.ts runScanJob (anonymous Stripe webhook scan) hard-pins trust: "untrusted".
    const execSrc = fs.readFileSync(path.join(ROOT, 'website', 'app', 'lib', 'scan-executor.ts'), 'utf8');
    assert.match(execSrc, /runScan\(repoUrl,\s*tier,\s*\{\s*credential:\s*\{\s*token:\s*"",\s*source:\s*"anonymous"\s*\},\s*trust:\s*"untrusted"\s*\}\)/);
  });

  it('positive control: contract detector catches a public route missing trust: "untrusted" or reading body.trust', () => {
    const missingTrust = 'export async function POST() { return runScan(url, "quick", { credential: anon }); }';
    assert.ok(auditRouteSource('playground/scan/route.ts', missingTrust).length > 0);
    assert.ok(auditRouteSource('new-public-scan/route.ts', missingTrust).length > 0);
    const clientTrust = 'export async function POST() { const t = body.trust; return runScan(url, "quick", { trust: "untrusted" }); }';
    assert.ok(auditRouteSource('playground/scan/route.ts', clientTrust).length > 0);
  });
});
