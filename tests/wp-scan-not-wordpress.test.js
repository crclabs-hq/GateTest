'use strict';

// A site that is not WordPress: every WordPress-only check says so plainly (NOT CHECKED), it never reports
// a pass ("no version leaks, Good") about a thing that is not there. A WordPress site keeps its results.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { buildWpScanResult, looksLikeWordPress, WP_ONLY_MODULES } = require('../website/app/wp/wp-scan-state');
const { WP_NOT_WORDPRESS_REASON } = require('../website/app/lib/not-checked-copy');

const pass = (module) => ({ module, checks: [{ name: `${module}:summary`, passed: true, severity: 'info', message: `${module}: no problems detected. Good.` }] });
const SUMMARY = { results: [...WP_ONLY_MODULES, 'wpExposedFiles'].map(pass) };
const NOT_WP = WP_NOT_WORDPRESS_REASON;

describe('looksLikeWordPress', () => {
  it('WordPress fingerprints in the page are recognised', () => {
    assert.equal(looksLikeWordPress({ html: '<link rel="stylesheet" href="/wp-content/themes/x/style.css">' }), true);
    assert.equal(looksLikeWordPress({ html: '<meta name="generator" content="WordPress 6.5">' }), true);
    assert.equal(looksLikeWordPress({ html: '<html></html>', headers: new Headers({ link: '<https://x/wp-json/>; rel="https://api.w.org/"' }) }), true);
  });
  it('CONTROL: a plain page is not WordPress; no page is "cannot tell"', () => {
    assert.equal(looksLikeWordPress({ html: '<html><body>Example Domain</body></html>' }), false);
    assert.equal(looksLikeWordPress(null), null);
  });
});

describe('buildWpScanResult over a site that is not WordPress', () => {
  it('every WordPress-only module is NOT CHECKED with the plain sentence; the generic file probe still counts', () => {
    const r = buildWpScanResult({ summary: SUMMARY, fullReport: false, siteIsWordPress: false });
    assert.deepEqual(r.notChecked.map((n) => n.module).sort(), [...WP_ONLY_MODULES].sort());
    for (const n of r.notChecked) assert.equal(n.reason, NOT_WP, n.module);
    assert.equal(r.checkedModules, 1, 'only wpExposedFiles ran');
    assert.equal(r.verdict, 'partial');
  });

  it('CONTROL: on a WordPress site, or when it cannot be told, the same results stay as they were', () => {
    for (const siteIsWordPress of [true, null, undefined]) {
      const r = buildWpScanResult({ summary: SUMMARY, fullReport: false, siteIsWordPress });
      assert.equal(r.notChecked.length, 0, String(siteIsWordPress));
      assert.equal(r.checkedModules, WP_ONLY_MODULES.length + 1);
    }
  });
});

// ── a hardened WordPress site (generator removed, paths rewritten) vs a plain site, through the real modules ──
const http = require('node:http');
const { after } = require('node:test');
const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTest } = require('../src/index');
const { scanHasWordPressEvidence } = require('../website/app/wp/wp-scan-state');

function server(kind) {
  const wpish = kind === 'hardened';
  const s = http.createServer((q, r) => {
    const u = q.url.split('?')[0];
    if (wpish && u === '/xmlrpc.php') { r.writeHead(405, { 'content-type': 'text/plain' }); return r.end('XML-RPC server accepts POST requests only.'); }
    if (wpish && u === '/wp-login.php') { r.writeHead(200, { 'content-type': 'text/html' }); return r.end('<html><body><form id="loginform"></form></body></html>'); }
    if (wpish && u === '/readme.html') { r.writeHead(200, { 'content-type': 'text/html' }); return r.end('<h1>WordPress</h1> Version 6.4.2'); }
    if (u === '/') { r.writeHead(200, { 'content-type': 'text/html' }); return r.end('<html><head><title>Site</title></head><body><h1>Hello</h1></body></html>'); }
    r.writeHead(404); r.end('nf');
  });
  return new Promise((ok) => s.listen(0, '127.0.0.1', () => ok(s)));
}
const servers = [];
const savedExit = process.exitCode;
after(() => { for (const s of servers) s.close(); process.exitCode = savedExit; });

async function scanOf(kind) {
  const s = await server(kind); servers.push(s);
  const url = `http://127.0.0.1:${s.address().port}`;
  const gt = new GateTest(makeTempDir('gt-wp-ev-'), { silent: true, hosted: false, trust: 'untrusted' });
  gt.init(); gt.config.set('targetUrl', url); gt.config.set('wpUrl', url);
  return gt.runModules([...WP_ONLY_MODULES, 'wpExposedFiles']);
}

describe('hardened WordPress vs plain site, real modules, home page with no WordPress fingerprint', () => {
  it('HARDENED: positive evidence in the scan, so it is WordPress: no "not WordPress" sentence, and the findings stand', async () => {
    const summary = await scanOf('hardened');
    assert.equal(scanHasWordPressEvidence(summary), true);
    const r = buildWpScanResult({ summary, fullReport: true, siteIsWordPress: false });
    assert.ok(!r.notChecked.some((n) => n.reason === NOT_WP), JSON.stringify(r.notChecked));
    assert.ok(r.findings.some((f) => /^wp/.test(f.module)), 'a WordPress finding is reported');
    assert.ok(r.checkedModules >= 5);
  });
  it('PLAIN: no evidence at all, so every WordPress-only check says so, and no WordPress finding is shown', async () => {
    const summary = await scanOf('plain');
    assert.equal(scanHasWordPressEvidence(summary), false);
    const r = buildWpScanResult({ summary, fullReport: true, siteIsWordPress: false });
    assert.deepEqual(r.notChecked.filter((n) => n.reason === NOT_WP).map((n) => n.module).sort(), [...WP_ONLY_MODULES].sort());
    assert.ok(!r.findings.some((f) => /^wp/.test(f.module)));
  });
  it('a failed WordPress-module check is NOT evidence (a catch-all site fails them all): only a content-verified wp-evidence check is', () => {
    const failedOnly = { results: [{ module: 'wpUserEnumerate', checks: [{ name: 'wp-user-enum:rest-api', passed: false, message: 'x' }] }, pass('wpVersionLeak')] };
    assert.equal(scanHasWordPressEvidence(failedOnly), false);
    const withEvidence = { results: [{ module: 'wpAdminProtection', checks: [{ name: 'wp-evidence:login-form', passed: true, message: 'x' }] }] };
    assert.equal(scanHasWordPressEvidence(withEvidence), true);
    const r = buildWpScanResult({ summary: withEvidence, fullReport: true, siteIsWordPress: false });
    assert.ok(!r.notChecked.some((n) => n.reason === NOT_WP));
  });
});
