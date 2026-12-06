'use strict';

const { describe, it } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const {
  DEFAULT_MAX_PAGES_PER_SITE,
  DEFAULT_MAX_TOTAL_PAGES,
  validateFleetCrawlTargets,
  evaluateFleetCrawlRun,
} = require('../src/core/fleet-crawl-verifier');

const cleanSite = (overrides = {}) => ({
  siteUrl: 'https://gatetest.io',
  probeOk: true,
  pagesCrawled: 58,
  maxPages: 60,
  brokenUrls: [],
  consoleErrors: [],
  timedOut: false,
  unparsedPages: 0,
  ...overrides,
});

describe('GT-F.64 validateFleetCrawlTargets', () => {
  it('passes valid HTTPS public domains and the real repo fleet-targets manifest', () => {
    const manifestPath = path.join(__dirname, '..', 'scripts', 'ops', 'fleet-targets.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const res = validateFleetCrawlTargets(manifest.platforms, { maxPagesPerSite: manifest.crawlMaxPages });
    assert.strictEqual(res.status, 'PASSED');
    assert.strictEqual(res.validTargets.length, manifest.platforms.length);
    assert.strictEqual(res.totalPlannedPages, manifest.platforms.length * manifest.crawlMaxPages);
    assert.deepStrictEqual(res.violations, []);

    const mixed = validateFleetCrawlTargets([
      'https://gatetest.io',
      { url: 'https://tallrig.com', maxPages: 45, resolvedIps: ['1.1.1.1'] },
    ]);
    assert.strictEqual(mixed.status, 'PASSED');
    assert.strictEqual(mixed.totalPlannedPages, DEFAULT_MAX_PAGES_PER_SITE + 45);
  });

  it('blocks non-HTTPS schemes, embedded URL credentials, and IP literals', () => {
    const bad = [
      ['http://gatetest.io', 'non-https-protocol'],
      ['ftp://gatetest.io/file', 'non-https-protocol'],
      ['https://admin:secret@gatetest.io', 'url-credentials-forbidden'],
      ['https://token@gatetest.io', 'url-credentials-forbidden'],
      ['https://8.8.8.8', 'ip-literal-not-allowed'],
      ['not a valid url', 'invalid-url'],
    ];
    for (const [url, expectedCode] of bad) {
      const res = validateFleetCrawlTargets([{ url }]);
      assert.strictEqual(res.status, 'BLOCKED', url);
      assert.strictEqual(res.validTargets.length, 0, url);
      assert.ok(res.violations.some((v) => v.code === expectedCode), url);
    }
  });

  it('reuses ssrf-guard to block loopback, RFC1918, mesh, link-local, metadata, and private resolved IPs', () => {
    const ssrfUrls = [
      'https://localhost', 'https://sub.localhost', 'https://127.0.0.1', 'https://[::1]',
      'https://[::ffff:127.0.0.1]', 'https://10.0.0.1', 'https://10.77.0.5', 'https://192.168.1.25',
      'https://172.16.0.9', 'https://169.254.1.2', 'https://[fe80::1]',
      'https://169.254.169.254/latest/meta-data/', 'https://[fd00:ec2::254]/',
      'https://metadata.google.internal', 'https://metadata.azure.com', 'https://100.100.100.200',
      'https://service.internal', 'https://staging.example',
    ];
    for (const url of ssrfUrls) {
      const res = validateFleetCrawlTargets([url]);
      assert.strictEqual(res.status, 'BLOCKED', url);
      assert.strictEqual(res.validTargets.length, 0, url);
    }

    const rebind = validateFleetCrawlTargets([
      { url: 'https://gatetest.io', resolvedIps: ['169.254.169.254'] },
      { url: 'https://tallrig.com', resolvedIps: ['10.77.0.5'] },
    ]);
    assert.strictEqual(rebind.status, 'BLOCKED');
    assert.ok(rebind.violations.some((v) => v.code === 'ssrf-metadata-host'));
    assert.ok(rebind.violations.some((v) => v.code === 'ssrf-internal-mesh'));
  });

  it('enforces per-site 60-page cap, fleet total page cap, and NOT CHECKED on empty targets', () => {
    const overSite = validateFleetCrawlTargets([{ url: 'https://gatetest.io', maxPages: 61 }]);
    assert.strictEqual(overSite.status, 'BLOCKED');
    assert.ok(overSite.violations.some((v) => v.code === 'max-pages-exceeded'));

    const elevenSites = Array.from({ length: 11 }, (_, i) => ({ url: `https://site${i}.gatetest.io`, maxPages: 60 }));
    const overFleet = validateFleetCrawlTargets(elevenSites);
    assert.strictEqual(overFleet.status, 'BLOCKED');
    assert.strictEqual(overFleet.totalPlannedPages, 660);
    assert.ok(overFleet.totalPlannedPages > DEFAULT_MAX_TOTAL_PAGES);
    assert.ok(overFleet.violations.some((v) => v.code === 'fleet-page-budget-exceeded'));

    const badCount = validateFleetCrawlTargets([{ url: 'https://gatetest.io', maxPages: 0 }]);
    assert.strictEqual(badCount.status, 'BLOCKED');
    assert.ok(badCount.violations.some((v) => v.code === 'invalid-max-pages'));

    assert.strictEqual(validateFleetCrawlTargets([]).status, 'NOT CHECKED');
    assert.strictEqual(validateFleetCrawlTargets(null).status, 'NOT CHECKED');
  });
});

describe('GT-F.64 evaluateFleetCrawlRun', () => {
  it('passes a clean deterministic multi-site crawl run', () => {
    const res = evaluateFleetCrawlRun([
      cleanSite({ siteUrl: 'https://gatetest.io', pagesCrawled: 58 }),
      cleanSite({ siteUrl: 'https://tallrig.com', pagesCrawled: 59 }),
      cleanSite({ siteUrl: 'https://docs.gatetest.io', pagesCrawled: 49 }),
    ], { expectedSiteCount: 3 });

    assert.strictEqual(res.status, 'PASSED');
    assert.strictEqual(res.sitesEvaluated, 3);
    assert.strictEqual(res.probeSuccessRate, 1);
    assert.strictEqual(res.totalPagesCrawled, 166);
    assert.strictEqual(res.brokenCount, 0);
    assert.deepStrictEqual(res.timedOutSites, []);
    assert.deepStrictEqual(res.violations, []);
  });

  it('refuses PASSED (returns NOT CHECKED) when incomplete, timed out, unparsed, zero-page, or missing probe', () => {
    assert.strictEqual(evaluateFleetCrawlRun([], { expectedSiteCount: 3 }).status, 'NOT CHECKED');

    const shortRun = evaluateFleetCrawlRun([cleanSite()], { expectedSiteCount: 3 });
    assert.strictEqual(shortRun.status, 'NOT CHECKED');
    assert.ok(shortRun.violations.some((v) => v.code === 'missing-expected-sites'));

    const timedOut = evaluateFleetCrawlRun([
      cleanSite({ siteUrl: 'https://gatetest.io' }),
      cleanSite({ siteUrl: 'https://tallrig.com', timedOut: true, pagesCrawled: 12 }),
    ], { expectedSiteCount: 2 });
    assert.strictEqual(timedOut.status, 'NOT CHECKED');
    assert.deepStrictEqual(timedOut.timedOutSites, ['https://tallrig.com']);

    const unparsed = evaluateFleetCrawlRun([cleanSite({ unparsedPages: 2 })], { expectedSiteCount: 1 });
    assert.strictEqual(unparsed.status, 'NOT CHECKED');
    assert.ok(unparsed.violations.some((v) => v.code === 'unparsed-pages'));

    const missingProbe = evaluateFleetCrawlRun([
      cleanSite({ siteUrl: 'https://gatetest.io' }),
      cleanSite({ siteUrl: 'https://tallrig.com', probeOk: undefined }),
    ], { expectedSiteCount: 2 });
    assert.strictEqual(missingProbe.status, 'NOT CHECKED');
    assert.strictEqual(missingProbe.probeSuccessRate, 1);
    assert.ok(missingProbe.violations.some((v) => v.code === 'probe-missing'));

    const zeroPages = evaluateFleetCrawlRun([cleanSite({ pagesCrawled: 0 })], { expectedSiteCount: 1 });
    assert.strictEqual(zeroPages.status, 'NOT CHECKED');
    assert.ok(zeroPages.violations.some((v) => v.code === 'zero-pages-crawled'));
  });

  it('blocks on maxPages overflow, broken URLs, low probe success rate, and lets BLOCKED beat NOT CHECKED', () => {
    const capOverflow = evaluateFleetCrawlRun([cleanSite({ pagesCrawled: 61, maxPages: 60 })]);
    assert.strictEqual(capOverflow.status, 'BLOCKED');
    assert.ok(capOverflow.violations.some((v) => v.code === 'max-pages-exceeded'));

    const broken = evaluateFleetCrawlRun([cleanSite({ brokenUrls: ['https://gatetest.io/404'] })]);
    assert.strictEqual(broken.status, 'BLOCKED');
    assert.strictEqual(broken.brokenCount, 1);
    assert.strictEqual(evaluateFleetCrawlRun([cleanSite({ brokenUrls: ['https://gatetest.io/404'] })], { maxBrokenPages: 1 }).status, 'PASSED');

    const threeSites = [
      cleanSite({ siteUrl: 'https://gatetest.io', probeOk: true }),
      cleanSite({ siteUrl: 'https://tallrig.com', probeOk: true }),
      cleanSite({ siteUrl: 'https://docs.gatetest.io', probeOk: false }),
    ];
    const lowProbe = evaluateFleetCrawlRun(threeSites);
    assert.strictEqual(lowProbe.status, 'BLOCKED');
    assert.strictEqual(lowProbe.probeSuccessRate, 0.6667);
    assert.ok(lowProbe.violations.some((v) => v.code === 'probe-success-rate-below-threshold'));
    assert.strictEqual(evaluateFleetCrawlRun(threeSites, { minProbeSuccessRate: 0.6 }).status, 'PASSED');

    const mixedFailure = evaluateFleetCrawlRun([
      cleanSite({ siteUrl: 'https://gatetest.io', timedOut: true }),
      cleanSite({ siteUrl: 'https://tallrig.com', brokenUrls: ['https://tallrig.com/500'] }),
    ], { expectedSiteCount: 3 });
    assert.strictEqual(mixedFailure.status, 'BLOCKED');
    assert.deepStrictEqual(mixedFailure.timedOutSites, ['https://gatetest.io']);
    assert.strictEqual(mixedFailure.brokenCount, 1);
  });
});
