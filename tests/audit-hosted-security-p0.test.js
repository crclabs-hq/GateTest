'use strict';

/**
 * Control-pair tests for Hosted Security P0 audit fixes:
 *   P0-1: Cross-tenant private-repo credential fallback & host-confusion URL bypass in v1 scan APIs
 *   P0-2: Hosted reporting.outputDir arbitrary directory/file write escape
 *   P0-3: Client-forged Merjax merge-gate verdict callback via POST /api/scan/run
 *   P0-4: Hosted SSRF & offline-mode bypass in SecurityModule._checkSecurityHeaders / _fetchHeaders
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { makeTempDir } = require('./helpers/tmp-dir');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { resolveReportDir } = require('../src/core/report-paths');
const { GateTestConfig } = require('../src/core/config');
const { TestResult } = require('../src/core/runner');
const { GateTest } = require('../src/index');
const SecurityModule = require('../src/modules/security');
const { engineChildEnv } = require('../website/app/lib/cli-engine-runner');
const { runWorkerTick } = require('../website/app/lib/scan-worker');

const ROOT = path.resolve(__dirname, '..');

const NEXT_STUB = {
  NextResponse: {
    json(body, init = {}) {
      const headers = new Map();
      return {
        status: init.status ?? 200,
        body,
        headers: { set: (k, v) => headers.set(k.toLowerCase(), v), get: (k) => headers.get(k.toLowerCase()) },
      };
    },
  },
};

function makeJsonReq(body, headers = {}) {
  const h = new Headers({ authorization: 'Bearer gt_live_test_key', ...headers });
  return {
    headers: h,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe('P0-1: v1 scan APIs read anonymously and reject host-confusion URLs', () => {
  it('POST /api/v1/scan rejects host-confusion URL targeting Merjax and runs valid GitHub URL inside withoutServerCredential (control pair)', async () => {
    const { readScope } = require('../website/app/lib/host-credential');
    const runScanCalls = [];
    const route = loadTsRoute('app/api/v1/scan/route.ts', {
      'next/server': NEXT_STUB,
      '@/app/lib/api-key': {
        authenticateApiKey: async () => ({ ok: true, key: { id: 'k1', tier_allowed: 'quick', rate_limit_per_hour: 60 } }),
        checkRateLimit: async () => null,
        findIdempotentCall: async () => null,
        recordApiCall: async () => {},
      },
      '@/app/lib/scan-executor': {
        runScan: async (url, tier, opts) => {
          runScanCalls.push({ url, tier, opts, scope: readScope.getStore() });
          return { status: 'complete', modules: [], totalIssues: 0, totalModules: 0, duration: 1 };
        },
        runScanDirect: async () => ({ status: 'complete', modules: [], totalIssues: 0, totalModules: 0, duration: 1 }),
      },
      '@/app/lib/slack-notifier': { notifyScanComplete: async () => {} },
      '@/app/lib/site-url': { siteUrl: () => 'https://gatetest.io' },
    });

    // Attack: Merjax private repo disguised with #github.com/a/b fragment
    const bad = await route.POST(makeJsonReq({ repo_url: 'https://merjax.com/victim/private-repo#github.com/a/b', tier: 'quick' }));
    assert.equal(bad.status, 400);
    assert.equal(runScanCalls.length, 0);

    // Control: valid GitHub URL runs inside anonymous withoutServerCredential scope
    const ok = await route.POST(makeJsonReq({ repo_url: 'https://github.com/acme/public-app', tier: 'quick' }));
    assert.equal(ok.status, 200);
    assert.equal(runScanCalls.length, 1);
    assert.deepEqual(runScanCalls[0].scope, { host: 'github', supplied: '' });
  });

  it('resolveRepoAuth withholds GitHub App & server PAT inside withoutServerCredential (control: outside scope resolves)', async () => {
    const { withoutServerCredential } = require('../website/app/lib/host-credential');
    const client = loadTsRoute('app/lib/gluecron-client.ts', {}); // retired-ok — existing filename
    let appCalls = 0;
    const fakeInstall = async () => { appCalls += 1; return { token: 'ghs_leaked_app_token' }; };
    const prevPat = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'ghp_leaked_box_pat';
    try {
      const inside = await withoutServerCredential('github', '', () =>
        client.resolveRepoAuth('victim', 'private-repo', { host: 'github', installationTokenForRepo: fakeInstall })
      );
      assert.equal(inside.token, null);
      assert.equal(inside.source, 'none');
      assert.equal(appCalls, 0, 'GitHub App installation token must never be minted inside anonymous scope');

      // Control: outside anonymous scope (signed webhook worker), App token resolves normally
      const outside = await client.resolveRepoAuth('victim', 'private-repo', { host: 'github', installationTokenForRepo: fakeInstall });
      assert.equal(outside.token, 'ghs_leaked_app_token');
      assert.equal(outside.source, 'github-app');
      assert.equal(appCalls, 1);
    } finally {
      if (prevPat === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevPat;
    }
  });

  it('runWorkerTick (api host) invokes runScan inside anonymous withoutServerCredential scope', async () => {
    const { readScope } = require('../website/app/lib/host-credential');
    const runScanCalls = [];
    const job = {
      id: 42,
      host: 'api',
      repository: 'https://github.com/acme/public-app',
      sha: '0'.repeat(40),
      attempts: 1,
      claim_id: 'claim-1',
      metadata: { url: 'https://github.com/acme/public-app', tier: 'quick', modules: ['syntax'] },
    };
    let claimed = false;
    const queueStore = {
      reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
      claimNextJob: async () => (claimed ? null : ((claimed = true), job)),
      extendClaim: async () => ({ ok: true }),
      markDone: async () => ({ updated: true }),
      markFailed: async () => ({ updated: true }),
      markNotChecked: async () => ({ updated: true }),
    };
    await runWorkerTick({
      sql: async () => [],
      queueStore,
      runScan: async (url, tier, opts) => {
        runScanCalls.push({ url, tier, opts, scope: readScope.getStore() });
        return { status: 'complete', modules: [], totalIssues: 0, totalModules: 1, completedModules: 1, duration: 5 };
      },
      env: {},
    });
    assert.equal(runScanCalls.length, 1);
    assert.deepEqual(runScanCalls[0].scope, { host: 'github', supplied: '' });
    assert.deepEqual(runScanCalls[0].opts.modules, ['syntax']);
  });
});

describe('P0-2: hosted scans disable on-disk artifacts and confine reporting.outputDir', () => {
  it('engineChildEnv sets GATETEST_NO_ARTIFACTS=1', () => {
    const env = engineChildEnv({});
    assert.equal(env.GATETEST_NO_ARTIFACTS, '1');
    assert.equal(env.GATETEST_NO_TELEMETRY, '1');
  });

  it('resolveReportDir refuses outside-workspace outputDir in hosted mode but honours it locally (control pair)', () => {
    const dir = makeTempDir('gt-p0-report-paths-');
    const escapeTarget = makeTempDir('gt-p0-escape-');
    try {
      const cfg = new GateTestConfig(dir);
      cfg.config.reporting = { ...(cfg.config.reporting || {}), outputDir: escapeTarget };

      // Control: local non-hosted CLI honours explicit outputDir
      assert.equal(resolveReportDir(cfg), path.resolve(escapeTarget));

      // Attack: hosted scan confines escaping outputDir back inside projectRoot
      cfg._runnerOptions = { hosted: true };
      const hostedDir = resolveReportDir(cfg);
      const rel = path.relative(path.resolve(dir), path.resolve(hostedDir));
      assert.ok(!rel.startsWith('..') && !path.isAbsolute(rel), `expected path inside workspace, got ${hostedDir}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(escapeTarget, { recursive: true, force: true });
    }
  });

  it('GateTest hosted run writes zero artifacts even when .gatetest.json sets an external reporting.outputDir (control: local writes)', async () => {
    const repoDir = makeTempDir('gt-p0-hosted-repo-');
    const outsideHosted = makeTempDir('gt-p0-outside-hosted-');
    const outsideLocal = makeTempDir('gt-p0-outside-local-');
    const prevExit = process.exitCode;
    try {
      fs.writeFileSync(path.join(repoDir, 'index.js'), 'const a = 1;\nmodule.exports = a;\n');
      fs.writeFileSync(path.join(repoDir, '.gatetest.json'), JSON.stringify({
        reporting: { outputDir: outsideHosted },
      }));
      const gtHosted = new GateTest(repoDir, { hosted: true, silent: true });
      await gtHosted.init();
      const hostedSummary = await gtHosted.runModules(['syntax']);
      assert.equal(hostedSummary.gateStatus, 'PASSED');
      assert.deepEqual(fs.readdirSync(outsideHosted), [], 'hosted scan must not write any report outside workspace');

      // Control: non-hosted local CLI run still honours reporting.outputDir
      fs.writeFileSync(path.join(repoDir, '.gatetest.json'), JSON.stringify({
        reporting: { outputDir: outsideLocal },
      }));
      const gtLocal = new GateTest(repoDir, { hosted: false, silent: true });
      await gtLocal.init();
      const localSummary = await gtLocal.runModules(['syntax']);
      assert.equal(localSummary.gateStatus, 'PASSED');
      assert.ok(fs.readdirSync(outsideLocal).length > 0, 'control: non-hosted run writes report artifacts to outputDir');
    } finally {
      process.exitCode = prevExit;
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(outsideHosted, { recursive: true, force: true });
      fs.rmSync(outsideLocal, { recursive: true, force: true });
    }
  });
});

describe('P0-3: POST /api/scan/run cannot forge authenticated Merjax callbacks', () => {
  it('scan/run/route.ts gates Merjax callback emission strictly on isAdmin (control: worker tick emits from signed rows)', () => {
    const runSrc = fs.readFileSync(path.join(ROOT, 'website', 'app', 'api', 'scan', 'run', 'route.ts'), 'utf8');
    const tickSrc = fs.readFileSync(path.join(ROOT, 'website', 'app', 'api', 'scan', 'worker', 'tick', 'route.ts'), 'utf8');
    const callbackFn = 'sendGluecronCallback'; // retired-ok — existing helper export name
    const idx = runSrc.lastIndexOf(callbackFn);
    assert.ok(idx > 0);
    const guardWindow = runSrc.slice(Math.max(0, idx - 260), idx);
    assert.match(guardWindow, /\bisAdmin\s*&&/, 'non-admin caller must never trigger Merjax callback from /api/scan/run');
    assert.ok(tickSrc.includes(callbackFn), 'control: signed worker tick must still emit Merjax callbacks');
  });
});

describe('P0-4: SecurityModule._checkSecurityHeaders & _fetchHeaders enforce hosted/offline/SSRF guards', () => {
  it('hosted scan refuses repo-configured liveCrawler.url without making any network request', async () => {
    let hit = false;
    const srv = http.createServer((_req, res) => { hit = true; res.end('ok'); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const { port } = srv.address();
    try {
      const mod = new SecurityModule();
      mod.hosted = true;
      const cfg = new GateTestConfig(process.cwd());
      cfg.config.liveCrawler = { url: `http://127.0.0.1:${port}/secret` };
      cfg._runnerOptions = { hosted: true };
      const res = new TestResult('security');
      await mod._checkSecurityHeaders(cfg, res);
      assert.equal(hit, false, 'hosted scan must never probe repo-configured URL');
      assert.ok(res.checks.some((c) => c.name === 'security:headers:not-checked' && c.notChecked === true));
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  it('offline mode refuses live security headers fetch without making any network request', async () => {
    let hit = false;
    const srv = http.createServer((_req, res) => { hit = true; res.end('ok'); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const { port } = srv.address();
    const prev = process.env.GATETEST_OFFLINE;
    process.env.GATETEST_OFFLINE = '1';
    try {
      const mod = new SecurityModule();
      mod.hosted = false;
      const cfg = new GateTestConfig(process.cwd());
      cfg.config.liveCrawler = { url: `http://127.0.0.1:${port}/` };
      const res = new TestResult('security');
      await mod._checkSecurityHeaders(cfg, res);
      assert.equal(hit, false, 'offline mode must never make outbound HTTP requests');
      assert.ok(res.checks.some((c) => c.name === 'security:headers:not-checked' && c.notChecked === true));
    } finally {
      if (prev === undefined) delete process.env.GATETEST_OFFLINE;
      else process.env.GATETEST_OFFLINE = prev;
      await new Promise((r) => srv.close(r));
    }
  });

  it('_fetchHeaders blocks private/metadata URLs by default and allows loopback when hosted === false (control pair)', async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'X-Content-Type-Options': 'nosniff' });
      res.end('ok');
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const { port } = srv.address();
    try {
      const hostedMod = new SecurityModule();
      hostedMod.hosted = true;
      await assert.rejects(
        () => hostedMod._fetchHeaders(`http://127.0.0.1:${port}/`, 2000),
        (err) => err && err.name === 'GuardedFetchError' && err.blocked === true
      );

      const cliMod = new SecurityModule();
      cliMod.hosted = false;
      const headers = await cliMod._fetchHeaders(`http://127.0.0.1:${port}/`, 2000);
      assert.equal(headers['x-content-type-options'], 'nosniff');
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });
});
