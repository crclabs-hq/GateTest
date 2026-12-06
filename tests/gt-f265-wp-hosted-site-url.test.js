'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  WP_ELEVEN_CHECKS,
  resolveHostedWpSiteUrl,
  buildWpHostedScanOptions,
  evaluateWpElevenCheckCoverage,
} = require('../src/core/wp-hosted-site-url');

const MODULES_DIR = path.join(__dirname, '..', 'src', 'modules');

function makePassingElevenResults(overrides = {}) {
  return WP_ELEVEN_CHECKS.map((id) => ({
    module: id, status: 'passed', executed: true, blockingFindings: 0, ...(overrides[id] || {}),
  }));
}

function toCamelCase(kebab) {
  return kebab.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

describe('[GT-F.265] WP_ELEVEN_CHECKS canonical inventory', () => {
  it('is frozen with 11 unique IDs matching every src/modules/wp-*.js file on disk', () => {
    assert.equal(Object.isFrozen(WP_ELEVEN_CHECKS), true);
    assert.equal(WP_ELEVEN_CHECKS.length, 11);
    assert.equal(new Set(WP_ELEVEN_CHECKS).size, 11);

    for (const id of WP_ELEVEN_CHECKS) {
      const filePath = path.join(MODULES_DIR, `${id}.js`);
      assert.equal(fs.existsSync(filePath), true, `expected ${filePath} on disk`);
    }

    const diskIds = fs.readdirSync(MODULES_DIR)
      .filter((name) => name.startsWith('wp-') && name.endsWith('.js'))
      .map((name) => name.slice(0, -3))
      .sort();
    assert.deepEqual([...WP_ELEVEN_CHECKS].sort(), diskIds);
  });
});

describe('[GT-F.265] resolveHostedWpSiteUrl validation, normalization, and SSRF blocking', () => {
  it('POSITIVE CONTROL: accepts https URLs, normalizes host, and strips credentials and fragments', () => {
    assert.deepEqual(resolveHostedWpSiteUrl('HTTPS://Example.COM/'), {
      ok: true, siteUrl: 'https://example.com', origin: 'https://example.com',
    });

    const stripped = resolveHostedWpSiteUrl('https://admin:s3cr3t@blog.example.com:8443/wp?lang=en#top');
    assert.deepEqual(stripped, {
      ok: true, siteUrl: 'https://blog.example.com:8443/wp?lang=en', origin: 'https://blog.example.com:8443',
    });
    assert.equal(stripped.siteUrl.includes('admin'), false);
    assert.equal(stripped.siteUrl.includes('#top'), false);

    assert.deepEqual(resolveHostedWpSiteUrl('http://example.com/', { allowHttp: true }), {
      ok: true, siteUrl: 'http://example.com', origin: 'http://example.com',
    });
  });

  it('NEGATIVE CONTROL: rejects missing, malformed, disallowed protocol, and default http URLs', () => {
    const badInputs = [null, undefined, '', '   ', 'not-a-url', 'javascript:alert(1)', 'ftp://example.com', 'https://example.com/a b'];
    for (const bad of badInputs) {
      const res = resolveHostedWpSiteUrl(bad);
      assert.equal(res.ok, false, `expected reject for ${String(bad)}`);
      assert.equal(res.status, 'NOT CHECKED');
      assert.equal(res.siteUrl, null);
      assert.ok(res.reason);
    }

    const plainHttp = resolveHostedWpSiteUrl('http://example.com');
    assert.equal(plainHttp.ok, false);
    assert.equal(plainHttp.status, 'NOT CHECKED');
    assert.equal(plainHttp.reason, 'http_not_allowed');
  });

  it('NEGATIVE CONTROL: blocks SSRF loopback, RFC1918 private, link-local, and metadata hosts', () => {
    const ssrfTargets = [
      'https://localhost/wp-login.php', 'https://sub.localhost', 'https://127.0.0.1', 'https://127.42.0.9',
      'https://[::1]/', 'https://[::ffff:127.0.0.1]/', 'https://10.0.0.1', 'https://172.16.0.1',
      'https://172.31.255.254', 'https://192.168.1.1', 'https://169.254.169.254/latest/meta-data/',
      'https://169.254.10.20/', 'https://metadata.google.internal/computeMetadata/v1/',
      'https://metadata.google.internal./', 'https://metadata.azure.com', 'https://metadata',
      'https://instance-data', 'https://service.internal', 'https://intranet',
    ];
    for (const target of ssrfTargets) {
      const res = resolveHostedWpSiteUrl(target);
      assert.equal(res.ok, false, `expected SSRF block for ${target}`);
      assert.equal(res.status, 'NOT CHECKED');
      assert.equal(res.siteUrl, null);
      assert.match(res.reason, /^ssrf_blocked_/);
    }
  });
});

describe('[GT-F.265] buildWpHostedScanOptions handoff', () => {
  it('wires validated siteUrl/targetUrl/wpUrl without mutating baseOptions, and records skip reason when invalid', () => {
    const base = { suite: 'wp', hosted: true };
    const wired = buildWpHostedScanOptions(base, 'https://user:pw@site.example.org/#frag');
    assert.equal(wired.siteUrl, 'https://site.example.org');
    assert.equal(wired.targetUrl, 'https://site.example.org');
    assert.equal(wired.wpUrl, 'https://site.example.org');
    assert.equal(wired.siteUrlProvided, true);
    assert.equal(wired.wpChecksSkippedReason, null);
    assert.equal(wired.wpChecksExpected, WP_ELEVEN_CHECKS);
    assert.equal(base.siteUrl, undefined);

    const skipped = buildWpHostedScanOptions({ suite: 'wp', targetUrl: 'https://stale.example.org' }, 'https://127.0.0.1');
    assert.equal(skipped.siteUrl, null);
    assert.equal(skipped.targetUrl, null);
    assert.equal(skipped.wpUrl, null);
    assert.equal(skipped.siteUrlProvided, false);
    assert.equal(skipped.wpChecksSkippedReason, 'ssrf_blocked_loopback');
  });
});

describe('[GT-F.265] evaluateWpElevenCheckCoverage three-state honesty control pairs', () => {
  it('PASSED when siteUrlProvided is true and all 11 checks ran cleanly (kebab-case array or camelCase map)', () => {
    const arrayVerdict = evaluateWpElevenCheckCoverage(makePassingElevenResults(), { siteUrlProvided: true });
    assert.equal(arrayVerdict.status, 'PASSED');
    assert.equal(arrayVerdict.totalExpected, 11);
    assert.equal(arrayVerdict.executedChecks.length, 11);
    assert.deepEqual(arrayVerdict.missingChecks, []);

    const camelMap = {};
    for (const id of WP_ELEVEN_CHECKS) camelMap[toCamelCase(id)] = { status: 'passed', checks: [{ passed: true }] };
    const mapVerdict = evaluateWpElevenCheckCoverage(camelMap, { siteUrlProvided: true });
    assert.equal(mapVerdict.status, 'PASSED');
    assert.equal(mapVerdict.executedChecks.length, 11);
  });

  it('NOT CHECKED when siteUrlProvided is false, even if synthetic passing results are supplied', () => {
    const opts = buildWpHostedScanOptions({ suite: 'wp' }, '');
    const emptyVerdict = evaluateWpElevenCheckCoverage([], opts);
    assert.equal(emptyVerdict.status, 'NOT CHECKED');
    assert.equal(emptyVerdict.totalExpected, 11);
    assert.deepEqual(emptyVerdict.executedChecks, []);
    assert.equal(emptyVerdict.missingChecks.length, 11);
    assert.match(emptyVerdict.message, /no validated hosted site URL/i);

    const spoofed = evaluateWpElevenCheckCoverage(makePassingElevenResults(), { siteUrlProvided: false });
    assert.equal(spoofed.status, 'NOT CHECKED');
    assert.equal(spoofed.executedChecks.length, 0);
    assert.equal(spoofed.missingChecks.length, 11);
  });

  it('NOT CHECKED when any of the 11 checks is missing, skipped, or reports notChecked: true', () => {
    const partial = evaluateWpElevenCheckCoverage(makePassingElevenResults().slice(0, 10), { siteUrlProvided: true });
    assert.equal(partial.status, 'NOT CHECKED');
    assert.equal(partial.executedChecks.length, 10);
    assert.deepEqual(partial.missingChecks, [WP_ELEVEN_CHECKS[10]]);
    assert.match(partial.message, /wp-xmlrpc-exposed/);

    const skippedOne = makePassingElevenResults({ 'wp-version-leak': { status: 'skipped', skipped: true, reason: 'challenge page' } });
    const skippedVerdict = evaluateWpElevenCheckCoverage(skippedOne, { siteUrlProvided: true });
    assert.equal(skippedVerdict.status, 'NOT CHECKED');
    assert.deepEqual(skippedVerdict.missingChecks, ['wp-version-leak']);

    const silentNotChecked = makePassingElevenResults({
      'wp-exposed-files': { status: 'passed', checks: [{ passed: true, notChecked: true, message: 'baseline blocked' }] },
    });
    const honestVerdict = evaluateWpElevenCheckCoverage(silentNotChecked, { siteUrlProvided: true });
    assert.equal(honestVerdict.status, 'NOT CHECKED');
    assert.deepEqual(honestVerdict.missingChecks, ['wp-exposed-files']);
  });

  it('BLOCKED when any executed check reports blocking findings', () => {
    const withFinding = makePassingElevenResults({
      'wp-exposed-files': { status: 'passed', checks: [{ passed: false, severity: 'error', message: 'wp-config.php.bak exposed' }] },
    });
    const verdict = evaluateWpElevenCheckCoverage(withFinding, { siteUrlProvided: true });
    assert.equal(verdict.status, 'BLOCKED');
    assert.equal(verdict.totalExpected, 11);
    assert.deepEqual(verdict.blockingChecks, ['wp-exposed-files']);
    assert.match(verdict.message, /wp-exposed-files/);
  });
});

describe('[GT-F.265] hosted /api/wp/scan & /api/wp/scan/stream single-init URL handoff control pair', () => {
  const { loadTsRoute } = require('./helpers/load-ts-route');
  const { DEFAULT_CONFIG } = require('../src/core/config');
  const { applyLiveScanConfig } = require('../website/app/lib/live-scan-config');
  const { REGISTERED_WP_PROBE_CHECKS, applyWpHostedSiteUrl, buildWpScanResult } = require('../website/app/wp/wp-scan-state');
  const REAL_WP_SUITE_PROBES = DEFAULT_CONFIG.suites.wp.filter((name) => /^wp[A-Z]/.test(name));

  function makeRealWpSuiteResults(overrides = {}) {
    return REAL_WP_SUITE_PROBES.map((moduleName) => ({
      module: moduleName,
      status: 'passed',
      checks: [{ name: `${moduleName}:ok`, passed: true }],
      ...(overrides[moduleName] || {}),
    }));
  }

  async function invokeWpRoute(rel, stream, target, overrides = {}) {
    const seen = { initCalls: 0, configAtRun: null };
    class ResettingInitGateTest {
      constructor() { this.config = { data: {}, set(k, v) { this.data[k] = v; } }; this.registry = { list: () => [] }; }
      init() {
        seen.initCalls += 1;
        // Simulate a second init() wiping previously configured URLs (KI 203 regression guard).
        if (seen.initCalls > 1) this.config.data = {};
        return this;
      }
      async runSuite() {
        seen.configAtRun = { ...this.config.data };
        // Emits ONLY the real registered suites.wp modules (NO fabricated wp-probe-judge entry).
        return { results: makeRealWpSuiteResults(overrides) };
      }
    }
    const { POST } = loadTsRoute(rel, {
      'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
      '@/app/lib/full-report-auth': { checkFullReportAccessState: async () => ({ access: 'denied', reason: 'no_session' }) },
      '@/app/lib/ssrf-guard': { resolveAndValidateUrl: async (u) => ({ ok: true, url: new URL(u) }) },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/engine-entry-resolver.js': { resolveEngineEntry: () => 'fake-wp-engine' },
      'fake-wp-engine': { GateTest: ResettingInitGateTest },
      '@/app/lib/live-scan-config': { applyLiveScanConfig },
      '@/app/lib/live-scan-deadline': { fetchLivePageUnderDeadline: async () => ({ url: target, status: 200, headers: new Headers(), html: '<html><head><meta name="generator" content="WordPress 6.6"></head><body>hi</body></html>' }) },
      '@/app/lib/web-runtime-gate': { gateRuntimeScan: async () => ({ status: 'unavailable', reason: 'not_configured', checked: false }) },
    });
    const req = {
      headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) },
      json: async () => ({ url: target }),
    };
    const res = await POST(req);
    if (!stream) return { status: res.status, json: await res.json(), seen };
    const text = await res.text();
    const complete = [...text.matchAll(/event: (\w[\w:]*)\ndata: (.*)\n\n/g)].find((m) => m[1] === 'complete');
    assert.ok(complete, 'expected SSE complete event');
    return { status: res.status, json: JSON.parse(complete[2]), seen };
  }

  for (const [rel, stream] of [['app/api/wp/scan/route.ts', false], ['app/api/wp/scan/stream/route.ts', true]]) {
    it(`POSITIVE CONTROL (${rel}): calls gt.init() once, preserves URL, and passes against real suites.wp probes (no wp-probe-judge)`, async () => {
      const { status, json, seen } = await invokeWpRoute(rel, stream, 'https://wp.example.com');
      assert.equal(status, 200);
      assert.equal(seen.initCalls, 1, 'gt.init() must not be called a second time before runSuite("wp")');
      assert.equal(seen.configAtRun.targetUrl, 'https://wp.example.com');
      assert.equal(seen.configAtRun.wpUrl, 'https://wp.example.com');
      assert.equal(seen.configAtRun.siteUrl, 'https://wp.example.com');
      assert.equal(REGISTERED_WP_PROBE_CHECKS.includes('wp-probe-judge'), false);
      assert.equal(json.wpCheckCoverage.status, 'PASSED');
      assert.equal(json.wpCheckCoverage.totalExpected, REAL_WP_SUITE_PROBES.length);
      assert.equal(json.wpCheckCoverage.executedChecks.length, REAL_WP_SUITE_PROBES.length);
      assert.deepEqual(json.wpCheckCoverage.missingChecks, []);
    });
  }

  it('NEGATIVE CONTROL: absent URL clears targetUrl/webUrl/wpUrl and reports NOT CHECKED honestly', () => {
    const gt = { config: { data: {}, set(k, v) { this.data[k] = v; } } };
    gt.config.set('targetUrl', 'https://stale.example.com');
    gt.config.set('webUrl', 'https://stale.example.com');
    const wpScanOptions = applyWpHostedSiteUrl(gt, '');
    assert.equal(wpScanOptions.siteUrlProvided, false);
    assert.equal(gt.config.data.targetUrl, null);
    assert.equal(gt.config.data.webUrl, null);
    assert.equal(gt.config.data.wpUrl, null);
    const out = buildWpScanResult({
      summary: { results: makeRealWpSuiteResults() },
      fullReport: false,
      paused: false,
      wpScanOptions,
    });
    assert.equal(out.verdict, 'not_checked');
    assert.equal(out.checkedModules, 0);
    assert.equal(out.wpCheckCoverage.status, 'NOT CHECKED');
    assert.equal(out.wpCheckCoverage.missingChecks.length, REAL_WP_SUITE_PROBES.length);
  });

  it('REDACTION CONTROL PAIR: raw internal engine errors in skippedReasons are sanitized via customerReason()', async () => {
    const rawSecretErr = 'ECONNREFUSED 10.0.0.1:5432 at TCPConnectWrap.afterConnect (/srv/internal/probe.js:42)';
    const { status, json } = await invokeWpRoute('app/api/wp/scan/route.ts', false, 'https://wp.example.com', {
      wpAdminProtection: { status: 'skipped', skipKind: 'not_checked', error: rawSecretErr, checks: [] },
      wpXmlrpcExposed: { status: 'skipped', skipKind: 'not_checked', reasonKind: 'site-unreachable', error: rawSecretErr, checks: [] },
    });
    assert.equal(status, 200);
    assert.equal(json.wpCheckCoverage.status, 'NOT CHECKED');
    assert.equal(json.wpCheckCoverage.skippedReasons['wp-admin-protection'], 'not checked on this scan');
    assert.equal(json.wpCheckCoverage.skippedReasons['wp-xmlrpc-exposed'], 'the site did not answer or refused the scan');
    const serialized = JSON.stringify(json.wpCheckCoverage);
    assert.equal(serialized.includes('ECONNREFUSED'), false);
    assert.equal(serialized.includes('10.0.0.1'), false);
    assert.equal(serialized.includes('/srv/internal'), false);
  });
});
