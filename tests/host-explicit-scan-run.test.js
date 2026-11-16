'use strict';
/**
 * POST /api/scan/run (the paid-scan route, admin path here so no payment is
 * simulated) takes the host from the repository URL's parsed hostname and
 * passes it to the loader: a Gluecron URL never contacts a GitHub host (even
 * when the ping is refused and a GitHub PAT is configured), a GitHub URL never
 * contacts Gluecron, and a file the host refused is partial / not checked.
 */
const { describe, it, afterEach, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadRoute } = require('./helpers/route-harness');
const { loadRecordingClient, setHostEnv, fastClient } = require('./helpers/recording-host-client');

let restoreEnv;
let savedFetch;
beforeEach(() => { savedFetch = global.fetch; });
afterEach(() => { global.fetch = savedFetch; if (restoreEnv) restoreEnv(); });

function runPost({ glcAnswer, pat = true } = {}) {
  restoreEnv = setHostEnv({ pat });
  const { client, log } = loadRecordingClient({ glcAnswer });
  const { POST } = loadRoute('website/app/api/scan/run/route.ts', {
    '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => true },
    '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
    '@/app/lib/gluecron-client': fastClient(client),
    '@/app/lib/scan-engine-dispatch': {
      CLI_ENGINE_TIERS: new Set(['quick']),
      runEngineForTier: async () => ({ engineUsed: 'cli', modules: [{ name: 'syntax', status: 'passed', checks: 1, issues: 0, duration: 1 }], totalIssues: 0, engineMeta: undefined }),
    },
    '@/app/lib/scan-modules': { TIERS: { quick: ['syntax'] } },
    '@/app/lib/server-spend-guard': { withPaidRun: async (_paid, fn) => fn() },
    '@/app/lib/gluecron-callback': { sendGluecronCallback: async () => ({}) },
    '@/app/lib/issue-extractor': { extractIssuesFromModules: () => ({ fixable: [] }) },
    '@/app/lib/scan-telemetry-store': { recordScanBatch: async () => ({}) },
    '@/app/lib/audit-log-store': { recordEventIfConfigured: async () => null },
    '@/app/lib/usage-ledger': { recordUsageIfConfigured: async () => null, resolveAccountKey: () => 'k', aiTotalsFromModules: () => ({ aiCalls: 0, tokensIn: 0, tokensOut: 0, usd: 0 }), countBlockingFindings: () => 0 },
  });
  const post = async (repoUrl) => {
    const res = await POST({ json: async () => ({ repoUrl, tier: 'quick' }), headers: new Map() });
    return { status: res.status, body: await res.json() };
  };
  return { post, log };
}

describe('POST /api/scan/run: the host is the URL\'s parsed host', () => {
  for (const ping of [429, 503, 404, 401]) {
    it(`Gluecron URL, every Gluecron read answers ${ping}, GitHub PAT configured: zero GitHub requests, an error not a scan`, async () => {
      const { post, log } = runPost({ glcAnswer: () => ping });
      const { body } = await post('https://gluecron.com/o/r');
      assert.equal(log.github.length, 0, `GitHub contacted: ${log.github}`);
      assert.ok(log.gluecron.length >= 1, 'positive control: the Gluecron recorder saw the request');
      assert.ok(body.error, JSON.stringify(body).slice(0, 300));
    });
  }

  it('Gluecron URL, healthy: Gluecron only, full result', async () => {
    const { post, log } = runPost({});
    const { body } = await post('https://gluecron.com/o/r');
    assert.deepEqual(log.github, []);
    assert.equal(body.checked, 'full', JSON.stringify(body).slice(0, 400));
    assert.equal(body.partial, null);
  });

  it('GitHub URL: GitHub only, zero Gluecron requests', async () => {
    const { post, log } = runPost({});
    const { body } = await post('https://github.com/o/r');
    assert.deepEqual(log.gluecron, []);
    assert.ok(log.github.length >= 1, 'positive control: the GitHub recorder saw the request');
    assert.equal(body.checked, 'full');
  });

  it('a Gluecron file the host refused: not_checked with the sentence, never a clean result', async () => {
    const { post, log } = runPost({ glcAnswer: (p) => (p.includes('/contents/') ? 429 : 200) });
    const { body } = await post('https://gluecron.com/o/r');
    assert.deepEqual(log.github, []);
    assert.equal(body.checked, 'not_checked');
    assert.match(body.partial.sentence, /could be read|could not be read/);
    assert.match(body.partial.sentence, /not a pass/);
  });

  it('a host name in the path is not the host, and an unknown host is refused with no request', async () => {
    const a = runPost({});
    await a.post('https://github.com/gluecron.com/y');
    assert.deepEqual(a.log.gluecron, []);
    const b = runPost({});
    const refused = await b.post('https://evil.test/gluecron.com/o/r');
    assert.equal(refused.status, 400);
    assert.deepEqual([b.log.gluecron, b.log.github], [[], []]);
  });
});
