'use strict';

/**
 * SSRF for the fetchers built on node:http (no fetch to wrap): the live crawler
 * and the live-probe runner (apiHealth and the pen-test modules). They do not
 * follow redirects off the target, but they DO request URLs the page names
 * (`<img src="http://169.254.169.254/...">`, a form action, a stylesheet) and
 * dial whatever a name resolves to.
 *
 * A hosted scan hands them src/core/ssrf-guard.js NODE_EGRESS_GUARD: an IP
 * literal in a private range is refused before a socket opens, and the address a
 * name resolves to is checked AT CONNECT TIME, so the address dialled is the
 * address checked (no resolve-then-connect window, unlike the fetch-based paths).
 *
 * Control pairs (Doctrine #3): each refusal has the same URL reaching the local
 * fixture server when the guard is off, so "never requested" is a measurement.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const dns = require('node:dns');

const { NODE_EGRESS_GUARD, guardedLookup, literalHostBlockReason } = require('../src/core/ssrf-guard');
const { fetchPage, checkUrl, createExternalLinkChecker, normaliseCrawlUrl } = require('../src/modules/live-crawler-http-helpers');
const { crawlWithHttp } = require('../src/modules/live-crawler-http-engine');
const LiveCrawlerModule = require('../src/modules/live-crawler');
const { LiveProbeRunner } = require('../src/core/live-probe-runner');
const { makeTempDir } = require('./helpers/tmp-dir');

let server;
let port;
let hits;

before(async () => {
  server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    hits[p] = (hits[p] || 0) + 1;
    if (p === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><head><title>Home</title>
        <link rel="stylesheet" href="http://127.0.0.1:${port}/secret.css">
        <script src="http://[::1]:${port}/secret.js"></script></head>
        <body><p>${'A page with enough visible text to not look blank. '.repeat(6)}</p>
        <img src="http://127.0.0.1:${port}/secret.png" alt="a">
        <img src="http://pub-b.example.org:${port}/ok.png" alt="b"></body></html>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(p);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});
after(() => { server.close(); });
beforeEach(() => { hits = {}; });

/** "Public" fixture names dial the local server; every other name is left to the guard under test. */
const pinToFixture = (host, opts, cb) => (opts && opts.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4));
const FIXTURE_GUARD = Object.freeze({ lookup: pinToFixture, blockReason: literalHostBlockReason });

describe('crawler helpers: a hosted guard refuses private targets before and at connect', () => {
  it('a URL naming 127.0.0.1 is refused as blocked and never reaches the server; guard off reaches it', async () => {
    await assert.rejects(checkUrl(`http://127.0.0.1:${port}/secret.png`, 3000, undefined, FIXTURE_GUARD), (e) => e.blocked === true && /resolves-to-private-address/.test(e.message));
    assert.equal(hits['/secret.png'] || 0, 0);
    const control = await checkUrl(`http://127.0.0.1:${port}/secret.png`, 3000);
    assert.equal(control.status, 200);
    assert.equal(hits['/secret.png'], 1);
  });

  it('an IPv6 literal ([::1], [::ffff:7f00:1]) is refused before any socket opens', async () => {
    for (const host of ['[::1]', '[::ffff:7f00:1]', '[fe80::1]']) {
      await assert.rejects(checkUrl(`http://${host}:${port}/x`, 500, undefined, FIXTURE_GUARD), (e) => e.blocked === true, host);
    }
  });

  it('a name that resolves to loopback is refused at connect time by the real guard; guard off reaches the server', async () => {
    await assert.rejects(checkUrl(`http://localhost:${port}/rebound.png`, 3000, undefined, NODE_EGRESS_GUARD), (e) => /resolves-to-private-address/.test(e.message));
    assert.equal(hits['/rebound.png'] || 0, 0, 'the connection must never be made');
    const control = await checkUrl(`http://localhost:${port}/rebound.png`, 3000);
    assert.equal(control.status, 200);
    assert.equal(hits['/rebound.png'], 1);
  });

  it('control: a public name whose address passes the guard is fetched', async () => {
    const res = await fetchPage(`http://pub-a.example.org:${port}/page.html`, 3000, undefined, FIXTURE_GUARD);
    assert.equal(res.status, 200);
    assert.equal(hits['/page.html'], 1);
  });

  it('the external-link checker reports a refused link as blocked, not as broken', async () => {
    const check = createExternalLinkChecker(1000, undefined, FIXTURE_GUARD);
    const r = await check(`http://127.0.0.1:${port}/secret`);
    assert.equal(r.blocked, true);
    assert.equal(hits['/secret'] || 0, 0);
  });
});

function crawlCtx(baseUrl, guard) {
  return {
    baseUrl, maxPages: 1, timeout: 3000, pageTimeout: 3000, checkExternal: false,
    visited: new Set(), pages: [], errors: [], brokenLinks: [], brokenImages: [], redirects: [],
    queue: [normaliseCrawlUrl(baseUrl)], brokenScripts: [], brokenStylesheets: [],
    missingMetaDescription: [], missingCanonical: [], slowPages: [], slowThresholdMs: 5000,
    anchorMissingId: [], titlesByUrl: new Map(), timedOutPages: [], offSiteRedirects: [],
    crawlDeadlineTs: 0, rateLimited: [], blocked: [], aliasOf: new Map(), guard,
  };
}

describe('crawler engine: subresources a page names are checked against the guard', () => {
  it('an image, script and stylesheet aimed at internal addresses are NOT requested and are reported as blocked, never as broken', async () => {
    const ctx = crawlCtx(`http://pub-a.example.org:${port}/`, FIXTURE_GUARD);
    await crawlWithHttp(ctx);
    assert.deepEqual(ctx.blocked.map((b) => b.kind).sort(), ['image', 'script', 'stylesheet']);
    assert.equal(ctx.brokenImages.length + ctx.brokenScripts.length + ctx.brokenStylesheets.length, 0);
    for (const p of ['/secret.css', '/secret.js', '/secret.png']) assert.equal(hits[p] || 0, 0, `${p} must never be requested`);
    assert.equal(hits['/ok.png'], 1, 'control: the public image IS checked');
  });

  it('positive control: with no guard the same page makes the crawler request the internal image', async () => {
    const ctx = crawlCtx(`http://127.0.0.1:${port}/`, null);
    await crawlWithHttp(ctx);
    assert.equal(hits['/secret.png'], 1);
    assert.equal(ctx.blocked.length, 0);
  });
});

describe('LiveCrawlerModule: hosted by the runner\'s flag alone', () => {
  async function crawl(config) {
    const checks = [];
    const result = { addCheck: (name, passed, details) => checks.push({ name, passed, ...details }) };
    await new LiveCrawlerModule().run(result, {
      projectRoot: makeTempDir('gt-egress-crawl-'),
      getModuleConfig: () => ({
        url: `http://127.0.0.1:${port}/`, maxPages: 1, timeout: 3000, browser: false,
        checkExternal: false, checkSitemap: false, checkRobotsTxt: false, checkFavicon: false,
      }),
      get: () => undefined,
      ...config,
    });
    return checks;
  }

  it('a hosted scan whose target is internal fetches nothing', async () => {
    const checks = await crawl({ _runnerOptions: { hosted: true } });
    assert.equal(hits['/'] || 0, 0);
    const blocked = checks.find((c) => c.name === 'crawl:blocked-urls');
    assert.ok(blocked, JSON.stringify(checks.map((c) => c.name)));
    assert.deepEqual(blocked.details.map((d) => d.kind), ['page'], 'a refused main page is not checked, never a fetch failure');
    assert.ok(!checks.some((c) => /fetch-error|Failed to fetch/i.test(`${c.name} ${c.message}`)));
  });

  it('control: the same crawl, not hosted, reads the page', async () => {
    await crawl({});
    assert.equal(hits['/'], 1);
  });
});

describe('guardedLookup and literalHostBlockReason', () => {
  function withLookup(answer, fn) {
    const real = dns.lookup;
    dns.lookup = (host, opts, cb) => cb(null, answer, Array.isArray(answer) ? undefined : 4);
    return Promise.resolve(fn()).finally(() => { dns.lookup = real; });
  }

  it('refuses a name that resolves to a private address (any of them), passes a public one through', async () => {
    const lookup = (host, opts) => new Promise((resolve) => guardedLookup(host, opts, (err, address) => resolve({ err, address })));
    await withLookup('10.0.0.5', async () => assert.equal((await lookup('x.example.org', {})).err.message, 'resolves-to-private-address'));
    await withLookup([{ address: '93.184.216.34', family: 4 }, { address: '169.254.169.254', family: 4 }], async () => assert.equal((await lookup('x.example.org', { all: true })).err.message, 'resolves-to-private-address'));
    await withLookup('93.184.216.34', async () => assert.equal((await lookup('x.example.org', {})).address, '93.184.216.34'));
  });

  it('flags IP literals only: a name is left to the lookup', () => {
    assert.equal(literalHostBlockReason('127.0.0.1'), 'resolves-to-private-address');
    assert.equal(literalHostBlockReason('[::1]'), 'resolves-to-private-address');
    assert.equal(literalHostBlockReason('100.64.0.1'), 'resolves-to-private-address');
    assert.equal(literalHostBlockReason('93.184.216.34'), null);
    assert.equal(literalHostBlockReason('[2606:4700:4700::1111]'), null);
    assert.equal(literalHostBlockReason('example.org'), null);
    assert.equal(literalHostBlockReason('localhost'), null);
  });
});

describe('LiveProbeRunner (apiHealth, pen-test modules): the host check is the shared predicate, applied at connect', () => {
  // Authorized runner (signed scope lists the hosts, nothing private) so the egress layer is what answers.
  const { armProcess, makeAuthorization } = require('./helpers/pentest-auth');
  let restore;
  beforeEach(() => { restore = armProcess(); });
  after(() => { if (restore) restore(); });
  const authorized = (hosts, opts = {}) => {
    const f = makeAuthorization({ url: `http://${hosts[0]}/`, scope: { hosts } });
    return new LiveProbeRunner({ perRequestTimeoutMs: 500, authorization: f.authorization, ...opts });
  };

  it('refuses IPv6 and tailnet literals the old name list never knew', async () => {
    const urls = ['http://[::1]:9/', 'http://[::ffff:7f00:1]:9/', 'http://100.64.0.1:9/', 'http://[fd00::1]:9/'];
    for (const url of urls) {
      const res = await authorized([new URL(url).hostname]).probe({ url });
      assert.equal(res.blocked, true, url);
    }
  });

  it('refuses a public-looking name that resolves to a private address, without connecting', async () => {
    const real = dns.lookup;
    dns.lookup = (host, opts, cb) => cb(null, opts && opts.all ? [{ address: '10.0.0.5', family: 4 }] : '10.0.0.5', 4);
    try {
      const res = await authorized(['rebind.example.org']).probe({ url: 'http://rebind.example.org/x' });
      assert.equal(res.blocked, true);
      assert.match(res.reason, /resolves to a private address/);
    } finally { dns.lookup = real; }
  });

  it('control: a name that resolves to a public address is attempted (it fails on this network, but is not "blocked")', async () => {
    const real = dns.lookup;
    dns.lookup = (host, opts, cb) => cb(null, opts && opts.all ? [{ address: '192.0.2.1', family: 4 }] : '192.0.2.1', 4);
    try {
      const res = await authorized(['public.example.org'], { perRequestTimeoutMs: 300 }).probe({ url: 'http://public.example.org/x' });
      assert.notEqual(res.blocked, true);
      assert.equal(res.ok, false);
    } finally { dns.lookup = real; }
  });

  it('benign mode (apiHealth) keeps the egress deny and refuses payloads; config cannot select it for a pen-test module', async () => {
    const benign = new LiveProbeRunner({ benign: true, perRequestTimeoutMs: 300 });
    assert.equal((await benign.probe({ url: 'http://10.0.0.5/x' })).blocked, true);
    await assert.rejects(benign.probe({ url: 'http://example.org/x', payload: 'x' }), /no payloads/);
    const { prepareLiveRunner } = require('../src/core/live-probe-runner');
    const { runner } = await prepareLiveRunner({ runnerOpts: { benign: true } }, 'liveIdor', 'https://a.example.com').then((r) => ({ runner: r.runner || null, refusal: r.refusal }));
    assert.equal(runner, null, 'the gate still ran and refused (no consent)');
  });
});
