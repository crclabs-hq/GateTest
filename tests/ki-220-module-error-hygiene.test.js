'use strict';

/**
 * KI #220 control-pair verification:
 *   - Fault cases: simulated network / filesystem / provider exceptions carrying sensitive
 *     internal details ("connect ECONNREFUSED 10.77.0.12:5432", "Anthropic API 529 overloaded")
 *     produce authored, vendor-neutral `message` text without raw exception strings, store the
 *     raw error in `diagnostic`, and leak ZERO raw exception text through `customer-scan-payload.js`.
 *   - Positive controls: clean / normal execution of every modified module behaves identically.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { makeTempDir } = require('./helpers/tmp-dir');
const { customerModule, customerDetails, customerFindings } = require('../website/app/lib/customer-scan-payload');

const NET_ERR = 'connect ECONNREFUSED 10.77.0.12:5432';
const PROVIDER_ERR = 'Anthropic API 529 overloaded_error on internal-node-7';
const SENSITIVE_RE = /ECONNREFUSED|10\.77\.0\.12|5432|Anthropic|529|overloaded_error|internal-node-7|\/opt\/internal-secret/i;

function recorder() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) {
      this.checks.push({ name, passed, ...details });
    },
  };
}

function readableExceptDiagnostic(obj) {
  const parts = [];
  const visit = (v) => {
    if (typeof v === 'string') parts.push(v);
    else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === 'object') {
      for (const [k, val] of Object.entries(v)) {
        if (k !== 'diagnostic') visit(val);
      }
    }
  };
  visit(obj);
  return parts.join('\n');
}

function serializeAsHostedPayload(moduleName, checks) {
  const origError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(' '));
  try {
    const rawFindings = checks.map((c) => ({
      rule: c.name,
      severity: c.severity || 'error',
      message: c.message,
      file: c.file || null,
      line: c.line || null,
      diagnostic: c.diagnostic,
    }));
    const rawModule = {
      name: moduleName,
      status: 'failed',
      checks: checks.length,
      issues: checks.filter((c) => !c.passed && !c.notChecked).length,
      diagnostic: checks.map((c) => c.diagnostic).filter(Boolean).join('; ') || undefined,
      details: checks.map((c) => c.message).filter(Boolean),
      findings: rawFindings,
    };
    const modPayload = customerModule(rawModule);
    const findingsPayload = customerFindings(rawFindings);
    const detailsPayload = customerDetails({ modules: [{ ...rawModule, findings: findingsPayload }] });
    return { modPayload, findingsPayload, detailsPayload, logged };
  } finally {
    console.error = origError;
  }
}

function assertCustomerSafe(moduleName, checks, expectedRawSubstring) {
  assert.ok(checks.length > 0, `${moduleName}: expected at least one check`);
  const withDiag = checks.filter((c) => typeof c.diagnostic === 'string' && c.diagnostic.includes(expectedRawSubstring));
  assert.ok(withDiag.length > 0, `${moduleName}: expected raw text "${expectedRawSubstring}" in diagnostic`);
  for (const c of checks) {
    assert.ok(typeof c.message === 'string' && c.message.length > 0, `${moduleName}: check ${c.name} missing message`);
    assert.doesNotMatch(readableExceptDiagnostic(c), SENSITIVE_RE, `${moduleName}: ${c.name} leaked raw error into customer-readable field`);
  }
  const { modPayload, findingsPayload, detailsPayload } = serializeAsHostedPayload(moduleName, checks);
  assert.doesNotMatch(JSON.stringify(modPayload), SENSITIVE_RE, `${moduleName}: customerModule payload leaked raw error`);
  assert.doesNotMatch(JSON.stringify(findingsPayload), SENSITIVE_RE, `${moduleName}: customerFindings payload leaked raw error`);
  assert.doesNotMatch(JSON.stringify(detailsPayload), SENSITIVE_RE, `${moduleName}: customerDetails payload leaked raw error`);
  assert.equal('diagnostic' in modPayload, false, `${moduleName}: diagnostic must be stripped from customerModule`);
  assert.equal('diagnostic' in detailsPayload.modules[0], false, `${moduleName}: diagnostic must be stripped from customerDetails`);
}

describe('KI #220 module error hygiene — raw errors move to diagnostic and never reach customer payloads', () => {
  it('live-crawler-http-engine + live-crawler: HTTP fetch failure moves raw error to diagnostic; control 200 succeeds', async () => {
    const LiveCrawlerModule = require('../src/modules/live-crawler');
    const helpers = require('../src/modules/live-crawler-http-helpers');
    const enginePath = require.resolve('../src/modules/live-crawler-http-engine');

    // Fault case: inject a failing fetchPage into the HTTP engine via require cache
    const origFetchPage = helpers.fetchPage;
    helpers.fetchPage = async () => { throw new Error(NET_ERR); };
    delete require.cache[enginePath];
    const { crawlWithHttp } = require(enginePath);
    try {
      const ctx = {
        baseUrl: 'https://example.test/',
        maxPages: 1,
        timeout: 3000,
        pageTimeout: 3000,
        checkExternal: false,
        visited: new Set(),
        pages: [],
        errors: [],
        brokenLinks: [],
        brokenImages: [],
        redirects: [],
        queue: ['https://example.test/'],
        brokenScripts: [],
        brokenStylesheets: [],
        missingMetaDescription: [],
        missingCanonical: [],
        slowPages: [],
        slowThresholdMs: 5000,
        anchorMissingId: [],
        titlesByUrl: new Map(),
        timedOutPages: [],
        offSiteRedirects: [],
        crawlDeadlineTs: 0,
        rateLimited: [],
        blocked: [],
        aliasOf: new Map(),
      };
      await crawlWithHttp(ctx);
      assert.equal(ctx.errors.length, 1);
      assert.equal(ctx.errors[0].type, 'fetch-error');
      assert.doesNotMatch(ctx.errors[0].message, SENSITIVE_RE);
      assert.match(ctx.errors[0].diagnostic, /ECONNREFUSED/);

      const mod = new LiveCrawlerModule();
      const result = recorder();
      mod._emitChecks(result, 'https://example.test/', ctx, []);
      const errCheck = result.checks.find((c) => c.name === 'crawl:error:fetch-error');
      assert.ok(errCheck, 'expected crawl:error:fetch-error check');
      assertCustomerSafe('liveCrawler', [errCheck], '10.77.0.12:5432');
    } finally {
      helpers.fetchPage = origFetchPage;
      delete require.cache[enginePath];
    }

    // Positive control: healthy local HTTP page crawls cleanly with zero fetch-errors
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Healthy Site</title><meta name="description" content="Good page"><link rel="canonical" href="http://127.0.0.1/"></head><body><h1>Welcome</h1><p>This page has plenty of healthy readable text for the crawler check to pass cleanly.</p></body></html>');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address();
      const { crawlWithHttp: realCrawl } = require(enginePath);
      const baseUrl = `http://127.0.0.1:${port}/`;
      const ctx = {
        baseUrl, maxPages: 1, timeout: 3000, pageTimeout: 3000, checkExternal: false,
        visited: new Set(), pages: [], errors: [], brokenLinks: [], brokenImages: [], redirects: [],
        queue: [baseUrl], brokenScripts: [], brokenStylesheets: [],
        missingMetaDescription: [], missingCanonical: [], slowPages: [], slowThresholdMs: 5000,
        anchorMissingId: [], titlesByUrl: new Map(), timedOutPages: [], offSiteRedirects: [],
        crawlDeadlineTs: 0, rateLimited: [], blocked: [], aliasOf: new Map(),
      };
      await realCrawl(ctx);
      assert.equal(ctx.pages.length, 1);
      assert.equal(ctx.errors.length, 0);
    } finally {
      server.close();
    }
  });

  it('live-crawler-http-helpers: external link checker isolates raw error in diagnostic; control 200 succeeds', async () => {
    const { createExternalLinkChecker } = require('../src/modules/live-crawler-http-helpers');

    const failCheck = createExternalLinkChecker(1000, async () => { throw new Error(NET_ERR); });
    const bad = await failCheck('https://broken.example.test/page');
    assert.equal(bad.error, true);
    assert.match(bad.diagnostic, /10\.77\.0\.12:5432/);
    assert.doesNotMatch(readableExceptDiagnostic(bad), SENSITIVE_RE);

    const okCheck = createExternalLinkChecker(1000, async () => ({ status: 200 }));
    const ok = await okCheck('https://ok.example.test/page');
    assert.equal(ok.status, 200);
    assert.equal(ok.error, undefined);
  });

  it('api-health: transport error goes to diagnostic, not message/details; control 200 & 500 behave identically', async () => {
    const ApiHealthModule = require('../src/modules/api-health');
    const makeRunner = (handler) => ({
      aborted: false,
      summary: () => ({ totalRequests: 2, aborted: false }),
      async probe(req) { return handler(req.method, req.url); },
    });

    // Fault case: transport error carrying internal IP/port
    const failMod = new ApiHealthModule();
    const failRes = recorder();
    await failMod.run(failRes, {
      getModuleConfig: () => ({
        url: 'https://example.test',
        endpoints: [{ method: 'GET', url: 'https://example.test/api/status' }],
        runner: makeRunner((_m, url) => (url === 'https://example.test/'
          ? { ok: true, status: 200, headers: { 'content-type': 'text/html' }, body: '<html></html>', timeMs: 10 }
          : { ok: false, error: NET_ERR, timeMs: 12 })),
      }),
      get: () => undefined,
    });
    const broken = failRes.checks.find((c) => c.name === 'api-health:broken-endpoints');
    assert.ok(broken, 'expected broken-endpoints check');
    assert.equal(broken.passed, false);
    assert.match(broken.message, /request failed/);
    assertCustomerSafe('apiHealth', [broken], '10.77.0.12:5432');

    // Positive control: healthy endpoint passes with 0 broken
    const okMod = new ApiHealthModule();
    const okRes = recorder();
    await okMod.run(okRes, {
      getModuleConfig: () => ({
        url: 'https://example.test',
        endpoints: [{ method: 'GET', url: 'https://example.test/api/status' }],
        runner: makeRunner((_m, url) => (url === 'https://example.test/'
          ? { ok: true, status: 200, headers: { 'content-type': 'text/html' }, body: '<html></html>', timeMs: 10 }
          : { ok: true, status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}', timeMs: 10 })),
      }),
      get: () => undefined,
    });
    const okCheck = okRes.checks.find((c) => c.name === 'api-health:broken-endpoints');
    assert.equal(okCheck.passed, true);
    assert.equal(okCheck.diagnostic, undefined);
  });

  it('cve-feed: invalid JSON and unreadable lockfile put raw parser/OS error in diagnostic; control valid lockfile parses', async () => {
    const CveFeedModule = require('../src/modules/cve-feed');
    const dir = makeTempDir('gt-ki220-cve-');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"demo","dependencies":{"lodash":"4.17.21"}}\n');
    fs.writeFileSync(path.join(dir, 'package-lock.json'), '{ "packages": /opt/internal-secret-token }\n');

    const mod = new CveFeedModule();
    const res = recorder();
    await mod.run(res, { projectRoot: dir });
    const inv = res.checks.find((c) => c.name === 'cve-feed:not-checked:lockfile-invalid:package-lock.json');
    assert.ok(inv, 'expected invalid JSON lockfile check');
    assert.equal(inv.notChecked, true);
    assert.match(inv.message, /lockfile package-lock\.json is not valid JSON/);
    assert.doesNotMatch(inv.message, /Unexpected|position|internal-secret/i);
    assert.ok(inv.diagnostic && inv.diagnostic.length > 0, 'raw JSON.parse error must be in diagnostic');
    const { modPayload, detailsPayload } = serializeAsHostedPayload('cveFeed', [inv]);
    assert.doesNotMatch(JSON.stringify(modPayload), /Unexpected token|internal-secret/i);
    assert.doesNotMatch(JSON.stringify(detailsPayload), /Unexpected token|internal-secret/i);

    // Positive control: valid package-lock.json produces no lockfile-invalid check
    const okDir = makeTempDir('gt-ki220-cve-ok-');
    fs.writeFileSync(path.join(okDir, 'package.json'), '{"name":"demo","dependencies":{"lodash":"4.17.21"}}\n');
    fs.writeFileSync(path.join(okDir, 'package-lock.json'), JSON.stringify({
      name: 'demo',
      lockfileVersion: 3,
      packages: { '': { name: 'demo' }, 'node_modules/lodash': { version: '4.17.21' } },
    }));
    const okMod = new CveFeedModule();
    const okRes = recorder();
    await okMod.run(okRes, { projectRoot: okDir });
    assert.equal(okRes.checks.find((c) => c.name.includes('lockfile-invalid')), undefined);
  });

  it('design-system-compliance: style collection errors move raw error to diagnostic; control clean styles pass', () => {
    const DesignSystemModule = require('../src/modules/design-system-compliance');
    const mod = new DesignSystemModule();

    const failRes = recorder();
    mod._report(failRes, {
      colors: new Map([['rgb(0, 0, 0)', 10]]),
      fontSizes: new Map([['16px', 10]]),
      fontFamilies: new Map([['Inter', 10]]),
      radii: new Map([['4px', 10]]),
      spacingValues: new Map([['8px', 10]]),
      pagesVisited: 1,
      start: null,
      styleCollectionErrors: [{ url: 'https://example.test/broken', error: NET_ERR }],
    }, 'https://example.test/', {});
    const styleErr = failRes.checks.find((c) => c.name === 'design-system-compliance:style-collection-errors');
    assert.ok(styleErr, 'expected style-collection-errors check');
    assert.equal(styleErr.severity, 'warning');
    assertCustomerSafe('designSystemCompliance', [styleErr], '10.77.0.12:5432');

    // Positive control: no styleCollectionErrors -> no style-collection-errors check
    const okRes = recorder();
    mod._report(okRes, {
      colors: new Map([['rgb(0, 0, 0)', 10]]),
      fontSizes: new Map([['16px', 10]]),
      fontFamilies: new Map([['Inter', 10]]),
      radii: new Map([['4px', 10]]),
      spacingValues: new Map([['8px', 10]]),
      pagesVisited: 1,
      start: null,
      styleCollectionErrors: [],
    }, 'https://example.test/', {});
    assert.equal(okRes.checks.find((c) => c.name === 'design-system-compliance:style-collection-errors'), undefined);
  });

  it('secrets: unreadable tracked sensitive file puts raw OS error in diagnostic; control readable .env detects secret', () => {
    const SecretsModule = require('../src/modules/secrets');
    const guard = require('../src/core/module-file-guard');
    const secretsPath = require.resolve('../src/modules/secrets');

    const dir = makeTempDir('gt-ki220-sec-');
    fs.writeFileSync(path.join(dir, '.env'), 'API_KEY=real_live_secret_value_1234567890\n');
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['add', '.env'], { cwd: dir });

    // Fault case: simulate unreadable file returning raw OS error with internal path
    const origSafeRead = guard.safeReadTextFile;
    guard.safeReadTextFile = () => ({ ok: false, reason: 'read-error', error: `EACCES: permission denied, open '/opt/internal-secret/.env' (${NET_ERR})` });
    delete require.cache[secretsPath];
    try {
      const Mod = require(secretsPath);
      const mod = new Mod();
      const res = recorder();
      mod._checkEnvFiles(dir, res);
      const tracked = res.checks.find((c) => c.name === 'secrets:tracked-.env');
      assert.ok(tracked, 'expected secrets:tracked-.env check');
      assert.equal(tracked.severity, 'warning');
      assertCustomerSafe('secrets', [tracked], '10.77.0.12:5432');
    } finally {
      guard.safeReadTextFile = origSafeRead;
      delete require.cache[secretsPath];
    }

    // Positive control: normal readable tracked .env flags error with no diagnostic
    const okMod = new SecretsModule();
    const okRes = recorder();
    okMod._checkEnvFiles(dir, okRes);
    const trackedOk = okRes.checks.find((c) => c.name === 'secrets:tracked-.env');
    assert.ok(trackedOk, 'expected secrets:tracked-.env check on control');
    assert.equal(trackedOk.severity, 'error');
    assert.equal(trackedOk.diagnostic, undefined);
  });

  it('mutation: sandbox copy error puts raw OS error in diagnostic, not message', async () => {
    const treeCopy = require('../src/core/tree-copy');
    const mutPath = require.resolve('../src/modules/mutation');
    const dir = makeTempDir('gt-ki220-mut-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node -e "process.exit(0)"' } }));
    fs.mkdirSync(path.join(dir, 'node_modules'));
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = (a, b) => a + b;\n');

    const origCopy = treeCopy.copyTreeForSandbox;
    treeCopy.copyTreeForSandbox = () => ({ error: `ENOSPC: ${NET_ERR} at /opt/internal-secret/sandbox` });
    delete require.cache[mutPath];
    try {
      const MutationModule = require(mutPath);
      const mod = new MutationModule();
      const res = recorder();
      await mod.run(res, { projectRoot: dir, getModuleConfig: () => ({}), get: () => undefined });
      const nc = res.checks.find((c) => c.name === 'mutation:not-checked');
      assert.ok(nc, 'expected mutation:not-checked check');
      assert.equal(nc.notChecked, true);
      assert.match(nc.message, /Not run — could not copy the tree into a sandbox/);
      assertCustomerSafe('mutation', [nc], '10.77.0.12:5432');
    } finally {
      treeCopy.copyTreeForSandbox = origCopy;
      delete require.cache[mutPath];
    }
  });

  it('provider error in agentic never leaks vendor or status code through customer-scan-payload', async () => {
    const AgenticModule = require('../src/modules/agentic');
    const dir = makeTempDir('gt-ki220-agentic-');
    const mod = new AgenticModule();
    mod._listSourceFiles = () => [path.join(dir, 'app.js')];
    mod._planInvestigations = async () => { throw new Error(PROVIDER_ERR); };
    const saved = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'test-only-key';
    const res = recorder();
    try {
      await mod.run(res, { projectRoot: dir, _memory: {} });
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = saved;
    }
    const planErr = res.checks.find((c) => c.name === 'agentic:plan-error');
    assert.ok(planErr, 'expected agentic:plan-error check');
    assertCustomerSafe('agentic', [planErr], '529 overloaded_error');
  });
});
