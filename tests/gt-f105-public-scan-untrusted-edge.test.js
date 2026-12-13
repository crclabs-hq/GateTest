'use strict';
/**
 * GT-F.105 Hostile-Audit Edge Cases & Control Pairs:
 *   1. grade-page.js fail-closed slot presence & shape validation
 *      (null, false, "", 0, array, non-string mode, missing mode, dual-slot agreement).
 *   2. scan-worker-process.js JSON-stringified job.metadata, req:(playground|preview):
 *      event_id fallback, and anonymous Merjax door propagation (with owner-repo control).
 *   3. scan-worker-child.js fail-closed handling for malformed job.trust values while
 *      ignoring forged 'trusted'.
 *   4. scan-enqueue-poll.js & scan-worker.js anonymous Merjax door (scan-run / api-v1)
 *      enforces trust: 'untrusted' AND runWithTrust('untrusted', ...).
 *   5. POST /api/scan/run negative controls: proven owner ('customer-session') and
 *      authenticated admin preserve owner trust (trust === undefined).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadRoute } = require('./helpers/route-harness');
const { TRUST, scopedTrust } = require('../src/core/trust-context');
const { modelFromRow } = require('../website/app/lib/grade-page');
const { doorReadOf } = require('../website/app/lib/scan-enqueue-poll');
const { runWorkerTick } = require('../website/app/lib/scan-worker');
const { runJobInChild } = require('../website/app/lib/scan-worker-process');
const { runChild } = require('../website/app/lib/scan-worker-child');

const MODS = [{ name: 'syntax', status: 'passed' }, { name: 'secrets', status: 'passed' }];
const PKG = { path: 'package.json', content: '{"name":"f105-edge","version":"1.0.0"}\n' };

function gradeRow(resultJson) {
  return modelFromRow({
    repository: 'acme/edge',
    sha: 'a'.repeat(40),
    completed_at: '2026-12-13T00:00:00Z',
    result_json: { modules: MODS, findings: [], ...resultJson },
  });
}

describe('GT-F.105 edge: grade-page.js fail-closed trust slot validation', () => {
  it('positive controls: both slots valid untrusted, or one valid untrusted + other undefined', () => {
    const both = gradeRow({
      summary: { trust: { mode: TRUST.UNTRUSTED } },
      engineMeta: { trust: { mode: TRUST.UNTRUSTED } },
    });
    assert.equal(both.untrusted, true);
    assert.equal(both.grade, 'A');

    const undefSummary = gradeRow({
      summary: { trust: undefined },
      engineMeta: { trust: { mode: TRUST.UNTRUSTED } },
    });
    assert.equal(undefSummary.untrusted, true);
    assert.equal(undefSummary.grade, 'A');
  });

  it('fails closed when either present trust slot is null, falsy, array, or has non-string mode', () => {
    const badValues = [null, false, '', 0, [], {}, { mode: null }, { mode: 123 }, { mode: true }, 'untrusted'];
    for (const bad of badValues) {
      // Single malformed slot on engineMeta
      const onlyMeta = gradeRow({ engineMeta: { trust: bad } });
      assert.equal(onlyMeta.untrusted, false, `engineMeta.trust=${JSON.stringify(bad)} must fail closed`);
      assert.equal(onlyMeta.grade, null);

      // Malformed engineMeta.trust alongside valid summary.trust must STILL fail closed
      const mixedA = gradeRow({ summary: { trust: { mode: TRUST.UNTRUSTED } }, engineMeta: { trust: bad } });
      assert.equal(mixedA.untrusted, false, `summary untrusted + engineMeta.trust=${JSON.stringify(bad)} must fail closed`);
      assert.equal(mixedA.grade, null);

      // Malformed summary.trust alongside valid engineMeta.trust must STILL fail closed
      const mixedB = gradeRow({ summary: { trust: bad }, engineMeta: { trust: { mode: TRUST.UNTRUSTED } } });
      assert.equal(mixedB.untrusted, false, `summary.trust=${JSON.stringify(bad)} + engineMeta untrusted must fail closed`);
      assert.equal(mixedB.grade, null);
    }
  });
});

describe('GT-F.105 edge: scan-worker-process.js & scan-worker-child.js fail-closed trust', () => {
  const okTransport = (sentDocs) => ({
    exchange: async (doc) => {
      sentDocs.push(doc);
      return { text: JSON.stringify({ ok: true, result: { status: 'complete', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 1 } }) };
    },
  });

  it('runJobInChild forces trust: "untrusted" for JSON-string metadata, req:(playground|preview) event_id, and anonymous Merjax door', async () => {
    const sent = [];
    const transport = okTransport(sent);
    const base = { host: 'github', repository: 'acme/pub', sha: 'a'.repeat(40) };

    // 1. JSON-stringified metadata (matching DB string driver shape)
    await runJobInChild({
      job: { ...base, metadata: JSON.stringify({ requestKind: 'preview', trust: 'trusted' }) },
      token: null, runnerPath: '/tmp/r.js', transport, requireWall: false,
    });
    assert.equal(sent[0].trust, TRUST.UNTRUSTED, 'JSON-stringified preview metadata must force untrusted');

    // 2. req:(playground|preview): event_id even when metadata is absent
    await runJobInChild({
      job: { ...base, event_id: `req:playground:${'a'.repeat(32)}`, metadata: null },
      token: null, runnerPath: '/tmp/r.js', transport, requireWall: false,
    });
    assert.equal(sent[1].trust, TRUST.UNTRUSTED, 'req:playground event_id must force untrusted');

    // 3. Anonymous Merjax door for scan-run / api-v1 (via job.repo_url or metadata.url)
    await runJobInChild({
      job: { ...base, repo_url: 'https://merjax.com/acme/pub', metadata: JSON.stringify({ requestKind: 'scan-run' }) },
      token: null, runnerPath: '/tmp/r.js', transport, requireWall: false,
    });
    assert.equal(sent[2].trust, TRUST.UNTRUSTED, 'anonymous Merjax scan-run door must force untrusted');

    // 4. Negative control: normal GitHub repo-host webhook job preserves default (no forced untrusted)
    await runJobInChild({
      job: { ...base, event_id: 'gh:push:123', metadata: JSON.stringify({ repoVisibility: 'private' }) },
      token: 'ghs_x', runnerPath: '/tmp/r.js', transport, requireWall: false,
    });
    assert.equal(sent[3].trust, undefined, 'private repo-host webhook job must preserve owner trust');
  });

  it('runChild fails closed to "untrusted" on any malformed job.trust, while ignoring forged "trusted"', async () => {
    const seen = [];
    const loadRunner = () => ({ runScan: async (_u, _t, opts) => { seen.push(opts); return { status: 'complete' }; } });
    const runWith = (trust) => runChild(
      JSON.stringify({ requireWall: false, runnerPath: 'r', repoUrl: 'https://github.com/acme/pub', tier: 'quick', ...(trust === Symbol.for('omit') ? {} : { trust }) }),
      { loadRunner },
    );

    for (const malformed of ['UNTRUSTED', 'admin-override', false, 123, '', {}]) {
      await runWith(malformed);
      assert.equal(seen[seen.length - 1].trust, TRUST.UNTRUSTED, `malformed job.trust=${JSON.stringify(malformed)} must fail closed`);
    }
    for (const passthrough of ['trusted', null, Symbol.for('omit')]) {
      await runWith(passthrough);
      assert.equal(seen[seen.length - 1].trust, undefined, `job.trust=${String(passthrough)} must not override scope`);
    }
  });
});

describe('GT-F.105 edge: anonymous Merjax door for scan-run/api-v1 enforces untrusted in doorReadOf & scan-worker', () => {
  it('doorReadOf and runWorkerTick enforce trust: "untrusted" and untrusted scope for Merjax scan-run/api-v1 rows', async () => {
    for (const kind of ['scan-run', 'api-v1']) {
      const door = doorReadOf({ requestKind: kind }, 'https://merjax.com/acme/pub');
      assert.equal(door.merjax, true);
      assert.equal(door.opts.trust, TRUST.UNTRUSTED);

      const observed = [];
      const row = {
        id: 77, event_id: `req:${kind}:${'b'.repeat(32)}`, repository: 'merjax.com/acme/pub',
        sha: 'HEAD', host: 'api', attempts: 1, triggered_by: 'req:x', status: 'queued',
        metadata: { url: 'https://merjax.com/acme/pub', requestKind: kind, tier: 'quick', trust: 'trusted' },
      };
      const sql = Object.assign(async () => [], { query: async () => [] });
      await runWorkerTick({
        sql,
        queueStore: {
          reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
          claimNextJob: async () => row,
          markDone: async () => ({ updated: true, stale: false }),
          markFailed: async () => ({ updated: true, stale: false }),
          markNotChecked: async () => ({ updated: true, stale: false }),
        },
        runScan: async (url, tier, opts) => {
          observed.push({ url, tier, opts, scope: scopedTrust() });
          return { status: 'complete', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 1 };
        },
        sendCallback: async () => {},
      });
      assert.equal(observed.length, 1);
      assert.equal(observed[0].opts.trust, TRUST.UNTRUSTED);
      assert.equal(observed[0].opts.gatePublicMerjax, true);
      assert.equal(observed[0].scope, TRUST.UNTRUSTED);
    }
  });
});

describe('GT-F.105 edge: POST /api/scan/run negative controls preserve owner trust for proven owner and admin', () => {
  function buildScanRun({ isAdmin, credential }) {
    const dispatchCalls = [];
    const { POST } = loadRoute('website/app/api/scan/run/route.ts', {
      '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => isAdmin },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/paid-checkout-lookup': {
        lookupPaidCheckout: async () => ({
          state: 'paid',
          session: { customer: 'cus_1', customer_email: 'owner@example.com', metadata: { tier: 'quick', repo_url: 'https://github.com/acme/owned' } },
          pi: { metadata: { tier: 'quick', repo_url: 'https://github.com/acme/owned' }, status: 'succeeded' },
        }),
      },
      '@/app/lib/paid-run-http': {
        bindPaidSession: () => ({ ok: true, tier: 'quick', targetKey: 'github.com/acme/owned', target: { host: 'github.com', owner: 'acme', name: 'owned' } }),
        claimPaidRun: async () => ({ ok: true }),
        settlePaidRun: async () => {},
      },
      '@/app/lib/customer-repo-credential': { readCredentialOrAnonymous: async () => credential },
      '@/app/lib/gluecron-client': { // retired-ok: existing module filename
        loadRepoFiles: async () => ({ paths: ['package.json'], fileContents: [PKG], truncated: false, readCoverage: null }),
        resolveRepoAuth: async () => ({ token: 'ghs_admin', source: 'env' }),
        isRepoNotFound: () => false,
        withoutServerCredential: async (_h, _t, fn) => fn(),
      },
      '@/app/lib/scan-engine-dispatch': {
        CLI_ENGINE_TIERS: new Set(['quick', 'deterministic', 'full', 'scan_fix', 'nuclear']),
        runEngineForTier: async (input) => {
          dispatchCalls.push(input);
          return {
            modules: [{ name: 'secrets', status: 'passed', checks: 1, issues: 0, duration: 1 }],
            totalIssues: 0, engineUsed: 'cli', engineMeta: { trust: { mode: input.trust || 'trusted' } },
          };
        },
      },
      '@/app/lib/scan-telemetry-store': { recordScanBatch: async () => {} },
      '@/app/lib/audit-log-store': { recordEventIfConfigured: async () => {} },
      '@/app/lib/usage-ledger': { recordUsageIfConfigured: async () => null, resolveAccountKey: () => 'k', aiTotalsFromModules: () => ({ aiCalls: 0, tokensIn: 0, tokensOut: 0, usd: 0 }), countBlockingFindings: () => 0 },
    });
    return { POST, dispatchCalls };
  }

  const req = (body) => ({
    url: 'https://gatetest.io/api/scan/run',
    headers: { get: () => null },
    cookies: { get: () => undefined },
    json: async () => body,
    text: async () => JSON.stringify(body),
  });

  it('proven owner (customer-session) preserves owner trust (trust === undefined)', async () => {
    const { POST, dispatchCalls } = buildScanRun({ isAdmin: false, credential: { token: 'gho_x', source: 'customer-session' } });
    const res = await POST(req({ sessionId: 'cs_owner_1', repoUrl: 'https://github.com/acme/owned', tier: 'quick' }));
    assert.equal(res.status, 200);
    assert.equal(dispatchCalls.length, 1);
    assert.equal(dispatchCalls[0].trust, undefined, 'proven owner scan must preserve owner trust');
  });

  it('authenticated admin preserves owner trust (trust === undefined)', async () => {
    const { POST, dispatchCalls } = buildScanRun({ isAdmin: true, credential: { token: '', source: 'anonymous' } });
    const res = await POST(req({ repoUrl: 'https://github.com/acme/owned', tier: 'quick' }));
    assert.equal(res.status, 200);
    assert.equal(dispatchCalls.length, 1);
    assert.equal(dispatchCalls[0].trust, undefined, 'admin scan must preserve owner trust');
  });
});
