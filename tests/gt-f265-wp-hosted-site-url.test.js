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
