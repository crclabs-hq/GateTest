'use strict';

/**
 * WP plugin surface (WP-SURFACE defects 1, 2, 4, 5): the admin UI renders the
 * three-state result and never says "passed every check" unless the server
 * said clean; it offers a purchase only when the paywall is open; its request
 * timeout matches the route's maxDuration; the readme discloses the external
 * service.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { buildReportHtml, statusFor, checkoutUrl } = require('../wp-plugin/assets/js/admin.js');

const PASSED = 'passed every check';
const finding = { severity: 'error', title: 'XML-RPC is open', body: 'Turn it off.' };

describe('plugin report rendering', () => {
  it('clean says passed every check', () => {
    const html = buildReportHtml({ verdict: 'clean', findings: [], notChecked: [] }, {}, '');
    assert.ok(html.includes(PASSED));
  });

  it('not_checked says the site could not be scanned, lists the reasons, never passed', () => {
    const data = { verdict: 'not_checked', findings: [], notChecked: [{ module: 'wpVersion', reason: 'the site blocked the scanner' }] };
    const html = buildReportHtml(data, {}, '');
    assert.ok(!html.includes(PASSED));
    assert.match(html, /could not scan your site/i);
    assert.match(html, /wpVersion/);
    assert.match(html, /the site blocked the scanner/);
    assert.match(statusFor(data, (k, f) => f).text, /could not scan/i);
  });

  it('partial says how many things could not be checked and why, never passed', () => {
    const data = { verdict: 'partial', findings: [], notChecked: [{ module: 'a', reason: 'r1' }, { module: 'b', reason: 'r2' }] };
    const html = buildReportHtml(data, {}, '');
    assert.ok(!html.includes(PASSED));
    assert.match(html, /could not check 2 thing\(s\)\. Here is why/);
    assert.match(html, /r1/);
    assert.match(html, /r2/);
    assert.equal(statusFor(data, (k, f) => f).state, 'is-error');
  });

  it('findings render with their severity and the not-checked list when partial', () => {
    const html = buildReportHtml({ verdict: 'partial', findings: [finding], notChecked: [{ module: 'a', reason: 'r1' }] }, {}, '');
    assert.match(html, /severity-error/);
    assert.match(html, /XML-RPC is open/);
    assert.match(html, /r1/);
  });

  it('a stored result with no verdict (older plugin version) is never called clean', () => {
    const html = buildReportHtml({ findings: [] }, {}, '');
    assert.ok(!html.includes(PASSED));
    assert.match(html, /no coverage information/i);
  });

  it('reasons from the server are escaped', () => {
    const html = buildReportHtml({ verdict: 'not_checked', findings: [], notChecked: [{ module: '<b>x</b>', reason: '<img src=x onerror=1>' }] }, {}, '');
    assert.ok(!html.includes('<img'));
    assert.ok(!html.includes('<b>x'));
  });
});

describe('plugin paywall follows the server sales state', () => {
  const base = { verdict: 'findings', preview: true, findings: [finding] };

  it('open: a purchase link built from the server ctaUrl and the server price', () => {
    const data = { ...base, paywall: { state: 'open', remainingCount: 4, ctaUrl: '/checkout?tier=wp_health', fullReportPriceUsd: 19 } };
    const html = buildReportHtml(data, {}, 'https://gatetest.io');
    assert.match(html, /href="https:\/\/gatetest\.io\/checkout\?tier=wp_health"/);
    assert.match(html, /\$19/);
    assert.match(html, /4 more finding\(s\)/);
  });

  it('paused: no link, no price, the server paused line', () => {
    const data = { ...base, paywall: { state: 'paused', remainingCount: 4, message: 'Paid plans are not on sale yet. The free scan, App and CLI keep working.' } };
    const html = buildReportHtml(data, {}, 'https://gatetest.io');
    assert.ok(!html.includes('<a '));
    assert.ok(!html.includes('$'));
    assert.match(html, /Paid plans are not on sale yet/);
    assert.equal(checkoutUrl(data, 'https://gatetest.io'), '');
  });

  it('control: a paywall with no state offers nothing to buy', () => {
    const html = buildReportHtml({ ...base, paywall: { remainingCount: 2, ctaUrl: '/checkout?tier=wp_health' } }, {}, 'https://gatetest.io');
    assert.ok(!html.includes('<a '));
  });
});

describe('plugin package facts', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, 'wp-plugin', rel), 'utf8');

  it('the request timeout equals the scan route maxDuration', () => {
    const route = fs.readFileSync(path.join(ROOT, 'website/app/api/wp/scan/route.ts'), 'utf8');
    const maxDuration = Number(/export const maxDuration = (\d+)/.exec(route)[1]);
    const timeout = Number(/'timeout'\s*=>\s*(\d+)/.exec(read('includes/api-client.php'))[1]);
    assert.equal(timeout, maxDuration, 'the plugin must not wait longer than the route can run');
    assert.match(read('includes/api-client.php'), /gatetest_hc_timeout/);
  });

  it('readme has an External services section naming the service, the data and the policies', () => {
    const readme = read('readme.txt');
    const section = /== External services ==([\s\S]*?)\n== /.exec(readme);
    assert.ok(section, 'readme.txt needs an "== External services ==" section');
    const body = section[1];
    assert.match(body, /gatetest\.io/);
    assert.match(body, /site's public URL/);
    assert.match(body, /WordPress version/);
    assert.match(body, /plugin version/);
    assert.match(body, /Nothing is sent when the plugin is merely active|weekly/);
    assert.match(body, /gatetest\.io\/legal\/terms/);
    assert.match(body, /gatetest\.io\/legal\/privacy/);
  });

  it('what the readme says is sent is what the PHP sends', () => {
    const php = read('includes/api-client.php');
    for (const key of ["'url'", "'wpVersion'", "'pluginVersion'"]) {
      assert.ok(php.includes(key), `api-client.php no longer sends ${key}`);
    }
    assert.ok(!/get_option\('(blogname|admin_email)'|get_plugins\(|wp_get_theme\(/.test(php), 'api-client.php sends more than the readme discloses');
  });

  it('the website page quotes the generated wp suite size and no stale count', () => {
    const page = fs.readFileSync(path.join(ROOT, 'website/app/wp/page.tsx'), 'utf8');
    assert.ok(page.includes('siteStats.suites.wp'));
    assert.ok(!/\b30\+/.test(page), '"30+" is back on the /wp page');
    assert.ok(page.includes('SalesGate'), 'the /wp pricing section must be behind the sales gate');
    assert.ok(!/malware exposure/i.test(page), 'the page claims "malware exposure"; the module only inspects public HTML');
  });
});
