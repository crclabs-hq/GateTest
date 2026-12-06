'use strict';

/**
 * WP scan three-state answer (WP-SURFACE defect 1 and 2). The engine reports a
 * check it could not run as a PASSING info check with `notChecked: true`; the
 * routes used to drop it, so an unreachable site looked clean. These tests run
 * the response builder both /api/wp/scan and /api/wp/scan/stream use, with the
 * engine's suite summary stubbed at the boundary, in the four states.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { buildWpScanResult } = require('../website/app/wp/wp-scan-state');

const ran = (module, checks = [{ name: `${module}:ok`, passed: true, severity: 'info' }]) =>
  ({ module, status: 'passed', checks });
const notChecked = (module, message, reasonKind) => ({
  module,
  status: 'skipped',
  skipKind: 'not_checked',
  error: `NOT CHECKED: ${message}`,
  checks: [{ name: `${module}:not-checked`, passed: true, severity: 'info', notChecked: true, message, ...(reasonKind ? { reasonKind } : {}) }],
});
const finding = (module) => ({
  module,
  status: 'failed',
  checks: [{ name: 'wp-xmlrpc:enabled', passed: false, severity: 'error', message: 'xmlrpc.php is reachable' }],
});

const build = (results, extra = {}) => buildWpScanResult({ summary: { results }, fullReport: false, paused: false, ...extra });

describe('WP scan verdict: the four states', () => {
  it('clean: modules ran, nothing could not run, no findings', () => {
    const r = build([ran('wpVersion'), ran('wpAdmin')]);
    assert.equal(r.verdict, 'clean');
    assert.deepEqual(r.notChecked, []);
    assert.equal(r.findings.length, 0);
    assert.equal(r.checkedModules, 2);
  });

  it('findings: a finding and every module ran', () => {
    const r = build([ran('wpVersion'), finding('wpXmlrpc')]);
    assert.equal(r.verdict, 'findings');
    assert.equal(r.findings.length, 1);
    assert.deepEqual(r.notChecked, []);
  });

  it('all not-checked is NOT clean: the site could not be scanned, with the engine reason', () => {
    const r = build([notChecked('wpVersion', 'the site blocked the scanner'), notChecked('wpAdmin', 'the site did not answer')]);
    assert.equal(r.verdict, 'not_checked');
    assert.equal(r.checkedModules, 0);
    assert.deepEqual(r.notChecked, [
      { module: 'wpVersion', reason: 'the site blocked the scanner' },
      { module: 'wpAdmin', reason: 'the site did not answer' },
    ], 'our own specific reasons are on the authored list and survive the mapper');
    assert.match(r.healthScore.summary, /could not scan/i);
    assert.deepEqual(r.notCheckedModules, ['wpVersion', 'wpAdmin'], 'the shared result card reads the web-scan field names');
  });

  it('mixed is partial, not clean, with and without findings', () => {
    const quiet = build([ran('wpVersion'), notChecked('wpAdmin', 'login page timed out', 'site-unreachable')]);
    assert.equal(quiet.verdict, 'partial');
    assert.deepEqual(quiet.notChecked, [{ module: 'wpAdmin', reason: 'the site did not answer or refused the scan' }]);
    assert.deepEqual(build([ran('wpVersion'), notChecked('wpAdmin', 'login page timed out')]).notChecked, [{ module: 'wpAdmin', reason: 'not checked on this scan' }], 'control: no kind, no guess from the words');
    const skippedKind = { module: 'wpAdmin', status: 'skipped', skipKind: 'not_checked', reasonKind: 'offline', error: 'x', checks: [] };
    assert.equal(build([ran('wpVersion'), skippedKind]).notChecked[0].reason, 'not run in offline mode', 'a kind on the result alone reaches the list');
    assert.match(quiet.healthScore.summary, /could not check 1 thing\b/i);

    const loud = build([finding('wpXmlrpc'), notChecked('wpAdmin', 'login page timed out')]);
    assert.equal(loud.verdict, 'partial');
    assert.equal(loud.findings.length, 1);
  });

  it('a crashed module (runner notCheckedModules) is not-checked too', () => {
    const r = buildWpScanResult({
      summary: { results: [ran('wpVersion')], notCheckedModules: [{ module: 'wpAdmin', error: 'boom' }] },
      fullReport: false,
      paused: false,
    });
    assert.equal(r.verdict, 'partial');
    assert.equal(r.notChecked[0].module, 'wpAdmin');
  });

  it('control: an empty suite result is not clean either', () => {
    assert.equal(buildWpScanResult({ summary: { results: [] }, fullReport: false, paused: false }).verdict, 'not_checked');
    assert.equal(buildWpScanResult({ summary: {}, fullReport: false, paused: false }).verdict, 'not_checked');
  });
});

describe('WP scan paywall carries the sales state', () => {
  const many = Array.from({ length: 5 }, (_, i) => ({
    module: `m${i}`,
    status: 'failed',
    checks: [{ name: `wp-rule-${i}:bad`, passed: false, severity: 'error', message: `problem ${i}` }],
  }));

  it('open: a checkout URL and the price', () => {
    const r = build(many);
    assert.equal(r.paywall.state, 'open');
    assert.equal(r.paywall.ctaUrl, '/checkout?tier=wp_health');
    assert.equal(typeof r.paywall.fullReportPriceUsd, 'number');
  });

  it('paused: no checkout URL, no price, the site-wide paused line', () => {
    const r = build(many, { paused: true });
    assert.equal(r.paywall.state, 'paused');
    assert.equal(r.paywall.ctaUrl, undefined);
    assert.equal(r.paywall.fullReportPriceUsd, undefined);
    assert.equal(r.paywall.message, require('../website/app/lib/sales-pause').SALES_PAUSED_LINE);
    assert.equal(r.paywall.remainingCount, r.totalClusters - r.findings.length);
  });

  it('a full report has no paywall at all', () => {
    assert.equal(build(many, { fullReport: true }).paywall, null);
  });
});

describe('both routes use the one builder', () => {
  it('neither route still filters passing checks itself', () => {
    for (const rel of ['website/app/api/wp/scan/route.ts', 'website/app/api/wp/scan/stream/route.ts']) {
      const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
      assert.ok(src.includes('buildWpScanResult'), `${rel} must build its result with buildWpScanResult`);
      assert.ok(!src.includes('c.passed === true'), `${rel} must not drop passing checks itself`);
      assert.ok(!src.includes('fullReportPriceUsd'), `${rel} must not carry its own price`);
    }
  });
});
