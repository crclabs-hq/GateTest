'use strict';

// A polite crawler: backoff is scoped to the rate-limit bucket, robots.txt Disallow is honoured for
// FETCHING (reported as not fetched), and sensitive auth endpoints are never requested. Every
// rule has the request that must be held back and the one beside it that must still go out.
// Local stub servers only; no real site is ever requested.
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const LiveCrawlerModule = require('../src/modules/live-crawler');
const helpers = require('../src/modules/live-crawler-http-helpers');
const { createMeter } = require('../src/modules/live-crawler-timing');
const { sensitiveAuthId, postOnlyHrefs, crawlDelayFor, CRAWL_DELAY_MAX_MS } = require('../src/modules/live-crawler-politeness');
const { parseRobots, crawlDelaySeconds } = require('../src/core/robots-txt');
const { notFetchedLines } = require('../src/modules/live-crawler-report');

const servers = [];
after(() => { for (const s of servers) s.close(); helpers._resetBackoff(); });

async function listen(handler) {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${server.address().port}`;
}

const FILLER = 'plenty of visible text here so the blank-page check stays quiet, and then some more of it';
const html = (title, links = '') => `<html><head><title>${title}</title><meta name="description" content="d"></head><body>${FILLER} ${links}</body></html>`;

async function crawl(handler, extra = {}) {
  helpers._resetBackoff();
  const requested = [];
  const stamps = [];
  const base = await listen((req, res) => { requested.push(req.url); stamps.push(Date.now()); handler(req, res); });
  const checks = [];
  const projectRoot = makeTempDir('gt-crawl-polite-');
  const config = {
    projectRoot,
    getModuleConfig: () => ({
      url: `${base}/`, maxPages: 20, timeout: 5000, browser: false,
      checkExternal: false, checkSitemap: false, checkRobotsTxt: false, checkFavicon: false, ...extra,
    }),
    get: () => undefined,
  };
  await new LiveCrawlerModule().run({ addCheck: (name, passed, details) => checks.push({ name, passed, details }) }, config);
  const dir = path.join(projectRoot, '.gatetest', 'reports');
  const file = fs.readdirSync(dir).find((f) => /^crawl-feedback\..*\.json$/.test(f));
  return {
    checks, requested, stamps, base,
    data: JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8')),
    report: fs.readFileSync(path.join(dir, file.replace('.json', '.md')), 'utf-8'),
  };
}

const site = (pages, robots) => (req, res) => {
  if (req.url === '/robots.txt') {
    if (robots === undefined) { res.writeHead(404); return res.end('no'); }
    res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(robots);
  }
  if (pages[req.url] === undefined) { res.writeHead(404); return res.end('nope'); }
  res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(pages[req.url]);
};

describe('backoff is scoped to the rate-limit bucket', () => {
  it('a 429 on /forgot-password does not slow /pricing, but does slow /forgot-password (control)', async () => {
    helpers._resetBackoff();
    const base = await listen((req, res) => {
      if (req.url === '/forgot-password') { res.writeHead(429, { 'Retry-After': '0' }); return res.end('x'); }
      res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html('ok'));
    });
    const first = await helpers.fetchPage(`${base}/forgot-password`, 5000);
    assert.strictEqual(first.rateLimited, true);
    const pricing = createMeter();
    assert.strictEqual((await helpers.fetchPage(`${base}/pricing`, 5000, undefined, null, pricing)).status, 200);
    assert.strictEqual(pricing.politenessMs, 0, 'another path is not slowed');
    assert.strictEqual(pricing.retryAfterMs, 0);
    const again = createMeter();
    await helpers.fetchPage(`${base}/forgot-password`, 5000, undefined, null, again);
    assert.ok(again.politenessMs >= 200, `the limited path IS backed off, got ${again.politenessMs}`);
  });

  it('Retry-After on /api/x delays only /api/x', async () => {
    helpers._resetBackoff();
    const base = await listen((req, res) => {
      if (req.url === '/api/x') { res.writeHead(429, { 'Retry-After': '1' }); return res.end('x'); }
      res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html('ok'));
    });
    assert.strictEqual((await helpers.fetchPage(`${base}/api/x`, 5000)).rateLimited, true);
    const other = createMeter();
    await helpers.fetchPage(`${base}/pricing`, 5000, undefined, null, other);
    // The meter records every wait the crawler imposed on itself: none means it went straight out.
    assert.strictEqual(other.politenessMs, 0, 'control: /pricing goes straight out');
    assert.strictEqual(other.retryAfterMs, 0);
    const same = createMeter();
    await helpers.fetchPage(`${base}/api/x`, 5000, undefined, null, same);
    assert.ok(same.retryAfterMs >= 800, `/api/x waits out its own Retry-After, got ${same.retryAfterMs}`);
  });

  it('a bucket named by RateLimit-Policy is shared by the paths that declared it, and by no others', async () => {
    helpers._resetBackoff();
    const base = await listen((req, res) => {
      const policy = req.url.startsWith('/api/') ? { 'RateLimit-Policy': '"burst";q=5;w=60' } : {};
      if (req.url === '/api/a' && req.headers['x-limit']) { res.writeHead(429, { ...policy, 'Retry-After': '0' }); return res.end('x'); }
      res.writeHead(200, { 'Content-Type': 'text/html', ...policy }); res.end(html('ok'));
    });
    await helpers.fetchPage(`${base}/api/b`, 5000); // /api/b declares the "burst" bucket
    await helpers.fetchPage(`${base}/api/a`, 5000, { 'x-limit': '1' }); // /api/a is limited in it
    const sibling = createMeter();
    await helpers.fetchPage(`${base}/api/b`, 5000, undefined, null, sibling);
    assert.ok(sibling.politenessMs >= 200, `same named bucket is backed off, got ${sibling.politenessMs}`);
    const unrelated = createMeter();
    await helpers.fetchPage(`${base}/pricing`, 5000, undefined, null, unrelated);
    assert.strictEqual(unrelated.politenessMs, 0, 'control: a path outside the bucket is not');
  });

  it('keeps one request in flight per host, and a hard cap on Retry-After', async () => {
    helpers._resetBackoff();
    assert.strictEqual(helpers.MAX_CONCURRENT_REQUESTS_PER_HOST, 1);
    let inFlight = 0;
    let maxSeen = 0;
    const base = await listen((req, res) => {
      inFlight += 1; maxSeen = Math.max(maxSeen, inFlight);
      setTimeout(() => { inFlight -= 1; res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html('ok')); }, 30);
    });
    await Promise.all([1, 2, 3, 4].map((n) => helpers.fetchPage(`${base}/p${n}`, 5000)));
    assert.strictEqual(maxSeen, 1);
    assert.strictEqual(helpers.retryAfterMs({ headers: { 'retry-after': '3600' } }, 0), helpers.RATE_LIMIT_MAX_WAIT_MS);
  });
});

describe('robots.txt Disallow is honoured for fetching', () => {
  const pages = {
    '/': html('Home', '<a href="/private/area">p</a> <a href="/pricing">x</a>'),
    '/pricing': html('Pricing'),
    '/private/area': html('Private'),
  };
  it('a Disallowed path is not requested and is reported; an allowed path is fetched', async () => {
    const r = await crawl(site(pages, 'User-agent: *\nDisallow: /private/\n'));
    assert.ok(!r.requested.includes('/private/area'), 'the Disallowed path was never requested');
    assert.ok(r.requested.includes('/pricing'), 'control: the allowed path was');
    assert.strictEqual(r.data.politeness.robotsSkippedPages, 1);
    assert.match(r.report, /# Not fetched: 1 page not fetched \(robots\.txt Disallow\)/);
    assert.ok(r.checks.some((c) => c.name === 'crawl:robots-not-fetched' && /1 page not fetched \(robots\.txt Disallow\)/.test(c.details.message)));
    assert.strictEqual(r.data.pagesScanned, 2, 'the skipped page is not counted as scanned');
  });

  it('control: with no Disallow the same page is fetched and nothing is reported skipped', async () => {
    const r = await crawl(site(pages, 'User-agent: *\nDisallow:\n'));
    assert.ok(r.requested.includes('/private/area'));
    assert.strictEqual(r.data.politeness.robotsSkippedPages, 0);
    assert.ok(!r.checks.some((c) => c.name === 'crawl:robots-not-fetched'));
  });

  it('applies Crawl-delay between requests and reports it; unlimited delays are capped', async () => {
    const r = await crawl(site({ '/': html('Home', '<a href="/pricing">x</a>'), '/pricing': html('Pricing') }, 'User-agent: *\nCrawl-delay: 1\n'));
    const at = (u) => r.stamps[r.requested.indexOf(u)];
    assert.ok(at('/pricing') - at('/') >= 900, `second page waited the Crawl-delay, got ${at('/pricing') - at('/')}ms`);
    assert.deepStrictEqual(r.data.politeness.crawlDelay, { requestedSeconds: 1, appliedMs: 1000, capped: false });
    assert.match(r.report, /robots\.txt Crawl-delay 1s, applied 1s/);
    const big = crawlDelayFor(parseRobots('User-agent: *\nCrawl-delay: 3600'));
    assert.deepStrictEqual(big, { requestedSeconds: 3600, appliedMs: CRAWL_DELAY_MAX_MS, capped: true });
    assert.strictEqual(crawlDelayFor(parseRobots('User-agent: *\nDisallow: /x')), null, 'control: no Crawl-delay, no pacing');
  });

  it('parses Crawl-delay for the matching group only, ignoring junk', () => {
    const robots = parseRobots('User-agent: *\nCrawl-delay: 5\n\nUser-agent: GateTest\nCrawl-delay: 2\n\nUser-agent: other\nCrawl-delay: abc');
    assert.strictEqual(crawlDelaySeconds(robots, 'GateTest'), 2);
    assert.strictEqual(crawlDelaySeconds(robots, 'Somebot'), 5);
    assert.strictEqual(crawlDelaySeconds(parseRobots('User-agent: *\nCrawl-delay: -1'), 'GateTest'), null);
  });
});

describe('sensitive auth endpoints are never requested', () => {
  const links = ['/logout', '/forgot-password', '/login/2fa', '/login', '/pricing'].map((l) => `<a href="${l}">x</a>`).join(' ')
    + ' <a href="/account/remove" data-method="post">remove</a>';
  const pages = { '/': html('Home', links), '/login': html('Login'), '/pricing': html('Pricing'), '/logout': html('out'), '/forgot-password': html('fp'), '/login/2fa': html('2fa'), '/account/remove': html('rm') };

  it('/logout, /forgot-password, /login/2fa and a POST link are not requested; /login is', async () => {
    const r = await crawl(site(pages));
    for (const u of ['/logout', '/forgot-password', '/login/2fa', '/account/remove']) assert.ok(!r.requested.includes(u), `${u} must not be requested`);
    assert.ok(r.requested.includes('/login') && r.requested.includes('/pricing'), 'control: /login and /pricing are');
    assert.strictEqual(r.data.politeness.sensitiveAuthSkipped, 4);
    assert.match(r.report, /# Not fetched: 4 sensitive auth URLs not fetched \(4 page\(s\), 0 asset\(s\), 0 link\(s\)\)/);
    assert.deepStrictEqual(r.data.politeness.sensitiveAuthSkippedUrls.map((s) => s.reason).sort(), ['logout', 'password-reset', 'requires-post', 'two-factor-otp']);
  });

  it('the explicit opt-in requests the pattern-table URLs, still never the POST link', async () => {
    const r = await crawl(site(pages), { allowSensitiveAuth: true });
    for (const u of ['/logout', '/forgot-password', '/login/2fa']) assert.ok(r.requested.includes(u), `${u} requested on opt-in`);
    assert.ok(!r.requested.includes('/account/remove'), 'a POST-only link is never fetched');
    assert.strictEqual(r.data.politeness.sensitiveAuthFetchedByOptIn, 3);
    assert.ok(r.checks.some((c) => c.name === 'crawl:sensitive-auth-opt-in'));
  });

  it('pattern table: whole segments fire, near-misses stay quiet', () => {
    const fires = ['/logout', '/auth/sign_out', '/forgot-password', '/users/password/new', '/reset_password', '/magic-link', '/login/otp', '/2fa',
      '/verify-email', '/unsubscribe', '/settings/delete-account', '/account/delete', '/x?action=logout'];
    const quiet = ['/login', '/pricing', '/docs/password-policy', '/blog/forgot-password-ux', '/signup', '/settings', '/docs/logout-hooks', '/verifying'];
    for (const p of fires) assert.ok(sensitiveAuthId(`https://x.test${p}`), `${p} should be sensitive`);
    for (const p of quiet) assert.strictEqual(sensitiveAuthId(`https://x.test${p}`), null, `${p} should be fetched`);
    const post = postOnlyHrefs('<a href="/a" data-method="delete">x</a><a href="/b" data-method="get">y</a><a hx-post="/c" href="/c">z</a><a href="/d">w</a>', 'https://x.test/');
    assert.deepStrictEqual([...post].sort(), ['https://x.test/a', 'https://x.test/c']);
  });

  it('notFetchedLines is empty for a crawl that skipped nothing', () => {
    assert.deepStrictEqual(notFetchedLines({}), []);
    assert.deepStrictEqual(notFetchedLines({ politeness: { robotsSkippedPages: 0, robotsSkippedAssets: 0, sensitiveAuthSkipped: 0 } }), []);
  });
});
