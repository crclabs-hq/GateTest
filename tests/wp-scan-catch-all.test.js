'use strict';

// A paid URL scan must not show a finding it cannot stand behind. Six sites through the REAL WordPress modules and the
// REAL state builder: a hardened WordPress (true positives stand), a plain static site, an SPA that answers 200 to every
// path, a site that redirects every path to /login, a WAF that 403s every path, and a server that 405s every non-home GET.
// For each, what the customer reads. Plus a redirect loop against the real fetch helper (bounded memory, ends as a result).

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTest } = require('../src/index');
const { buildWpScanResult, WP_ONLY_MODULES } = require('../website/app/wp/wp-scan-state');
const reason = require('../website/app/lib/not-checked-reason');
const helpers = require('../src/modules/live-crawler-http-helpers');

const PLAIN = '<!doctype html><html><head><title>App</title></head><body><div id="root"></div><h1>Hello</h1></body></html>';
const HARD = '<!doctype html><html><head><title>Hardened</title><link rel="stylesheet" href="/assets/s.css"></head><body><h1>Hi</h1></body></html>';
const html = (r, body, status = 200) => { r.writeHead(status, { 'content-type': 'text/html' }); r.end(body); };

const SITES = {
  hardened: (q, r) => {
    const u = q.url.split('?')[0];
    if (u === '/xmlrpc.php') { r.writeHead(405); return r.end('XML-RPC server accepts POST requests only.'); }
    if (u === '/wp-login.php') return html(r, '<html><body><form id="loginform"></form></body></html>');
    if (u === '/readme.html') return html(r, '<h1>WordPress</h1> Version 6.4.2');
    if (u === '/') return html(r, HARD);
    r.writeHead(404); r.end('nf');
  },
  plain: (q, r) => { if (q.url === '/') return html(r, PLAIN); r.writeHead(404); r.end('nf'); },
  spa: (q, r) => html(r, PLAIN),
  redirect: (q, r) => { if (q.url === '/' || q.url === '/login') return html(r, PLAIN); r.writeHead(302, { location: '/login' }); r.end(); },
  waf: (q, r) => { if (q.url === '/') return html(r, PLAIN); r.writeHead(403, { 'content-type': 'text/plain' }); r.end('Forbidden'); },
  method405: (q, r) => { if (q.url === '/' && q.method === 'GET') return html(r, PLAIN); r.writeHead(405, { 'content-type': 'text/plain' }); r.end('Method Not Allowed'); },
};
const servers = [];
// The engine sets process.exitCode when a gate fails (a stub site is expected to fail some checks): keep the test's own.
const savedExit = process.exitCode;
after(() => { for (const s of servers) s.close(); process.exitCode = savedExit; });

async function scan(kind) {
  const s = http.createServer(SITES[kind]);
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok)); servers.push(s);
  const url = `http://127.0.0.1:${s.address().port}`;
  const gt = new GateTest(makeTempDir('gt-catchall-'), { silent: true, hosted: false, trust: 'untrusted' });
  gt.init(); gt.config.set('targetUrl', url); gt.config.set('wpUrl', url);
  const summary = await gt.runModules([...WP_ONLY_MODULES, 'wpExposedFiles']);
  // The home page of every one of these sites carries no WordPress fingerprint, exactly the hard case.
  return buildWpScanResult({ summary, fullReport: true, siteIsWordPress: false });
}
const wpFindings = (r) => r.findings.filter((f) => /^wp/.test(f.module) || /\/wp-(admin|login)/.test(`${f.title} ${f.body}`));
const reasonsOfWpOnly = (r) => [...new Set(r.notChecked.filter((n) => WP_ONLY_MODULES.includes(n.module)).map((n) => n.reason))];

describe('what the customer reads, per kind of site (real modules, real state builder)', () => {
  it('HARDENED WordPress: true positives stand, no "not WordPress" sentence', async () => {
    const r = await scan('hardened');
    assert.ok(wpFindings(r).length >= 2, JSON.stringify(wpFindings(r).map((f) => f.title)));
    assert.ok(!reasonsOfWpOnly(r).includes(reason.SENTENCES.not_wordpress({})));
    assert.ok(r.checkedModules >= 5);
  });
  it('PLAIN static site: every WordPress-only check says it does not look like WordPress; no WordPress finding', async () => {
    const r = await scan('plain');
    assert.deepEqual(reasonsOfWpOnly(r), [reason.SENTENCES.not_wordpress({})]);
    assert.equal(wpFindings(r).length, 0);
  });
  it('SPA answering 200 to every path: "answers every address the same way", never "/wp-admin/ returned 200"', async () => {
    const r = await scan('spa');
    assert.deepEqual(reasonsOfWpOnly(r), [reason.SENTENCES.catch_all({})]);
    assert.equal(wpFindings(r).length, 0, JSON.stringify(wpFindings(r).map((f) => f.title)));
    assert.ok(!JSON.stringify(r.findings).includes('returned 200'));
  });
  it('redirect-everything-to-/login: "redirects every address", no finding', async () => {
    const r = await scan('redirect');
    assert.deepEqual(reasonsOfWpOnly(r), [reason.SENTENCES.redirect_all({})]);
    assert.equal(wpFindings(r).length, 0);
  });
  it('WAF answering 403 everywhere: "refused the request (HTTP 403)", no finding', async () => {
    const r = await scan('waf');
    assert.deepEqual(reasonsOfWpOnly(r), [reason.customerSafeReason('unknown paths answer HTTP 403, so the site blocks or fails the scanner')]);
    assert.match(reasonsOfWpOnly(r)[0], /HTTP 403/);
    assert.equal(wpFindings(r).length, 0);
  });
  it('405 for every non-home GET: "refused the request (HTTP 405)", and no "login page is hidden" claim', async () => {
    const r = await scan('method405');
    assert.match(reasonsOfWpOnly(r)[0], /HTTP 405/);
    assert.equal(wpFindings(r).length, 0);
    assert.ok(!JSON.stringify(r).includes('hidden / blocked'));
  });
});

describe('a redirect loop is bounded (real fetch helper)', () => {
  it('/login -> /login ends as a result with a loop flag, not an exhausted heap', async () => {
    const s = http.createServer((q, r) => { r.writeHead(302, { location: '/login' }); r.end(); });
    await new Promise((ok) => s.listen(0, '127.0.0.1', ok)); servers.push(s);
    const before = process.memoryUsage().heapUsed;
    const res = await helpers.fetchPage(`http://127.0.0.1:${s.address().port}/start`, 3000);
    assert.equal(res.redirectLoop, true);
    assert.ok(process.memoryUsage().heapUsed - before < 100 * 1024 * 1024, 'bounded memory');
  });
  it('an endless chain of DISTINCT redirects stops at the hop cap', async () => {
    let hits = 0;
    const s = http.createServer((q, r) => { hits += 1; const n = (parseInt(q.url.split('/n')[1], 10) || 0) + 1; r.writeHead(302, { location: `/n${n}` }); r.end(); });
    await new Promise((ok) => s.listen(0, '127.0.0.1', ok)); servers.push(s);
    const res = await helpers.fetchPage(`http://127.0.0.1:${s.address().port}/n0`, 3000);
    assert.equal(res.redirectLoop, true);
    assert.ok(hits <= 12, `${hits} requests`);
  });
  it('CONTROL: a short, finite same-origin chain still resolves to the final page', async () => {
    const s = http.createServer((q, r) => { if (q.url === '/a') { r.writeHead(302, { location: '/b' }); return r.end(); } html(r, PLAIN); });
    await new Promise((ok) => s.listen(0, '127.0.0.1', ok)); servers.push(s);
    const res = await helpers.fetchPage(`http://127.0.0.1:${s.address().port}/a`, 3000);
    assert.equal(res.redirectLoop, undefined);
    assert.equal(res.status, 200);
    assert.equal(res.redirected, true);
  });
});

describe('the web suite: the crawler\'s sitemap/robots probes do not turn a refusal into a missing file', () => {
  async function crawl(kind) {
    const s = http.createServer(SITES[kind]);
    await new Promise((ok) => s.listen(0, '127.0.0.1', ok)); servers.push(s);
    const url = `http://127.0.0.1:${s.address().port}`;
    const gt = new GateTest(makeTempDir('gt-crawl-'), { silent: true, hosted: false, trust: 'untrusted' });
    gt.init(); gt.config.set('targetUrl', url); gt.config.set('webUrl', url); gt.config.set('modules.liveCrawler.browser', false);
    const run = await gt.runModules(['liveCrawler']);
    return run.results[0].checks;
  }
  it('WAF 403 on /sitemap.xml: not checked, never "No /sitemap.xml found"', async () => {
    const checks = await crawl('waf');
    assert.ok(checks.some((c) => c.name === 'crawl:sitemap-missing:not-checked'), checks.map((c) => c.name).join());
    assert.ok(!checks.some((c) => c.name === 'crawl:sitemap-missing' && c.passed === false));
  });
  it('CONTROL: a real 404 on /sitemap.xml is still reported missing', async () => {
    const checks = await crawl('plain');
    assert.ok(checks.some((c) => c.name === 'crawl:sitemap-missing' && c.passed === false));
  });
});
