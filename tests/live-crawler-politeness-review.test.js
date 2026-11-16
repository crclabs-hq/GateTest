'use strict';

// Review fixes for the polite crawler: the browser engine's robots wiring, skipped URLs not charged to
// the page budget, an honest result label, counts by kind (pages / assets / links), the politeness cap
// and the in-loop crawl deadline, and the tightened sensitive-URL table. Local stubs only.
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const LiveCrawlerModule = require('../src/modules/live-crawler');
const helpers = require('../src/modules/live-crawler-http-helpers');
const { createMeter } = require('../src/modules/live-crawler-timing');
const { sensitiveAuthId, createPolicy } = require('../src/modules/live-crawler-politeness');
const { parseRobots } = require('../src/core/robots-txt');
const { crawlResultLabel, buildCrawlFindings, notFetchedLines } = require('../src/modules/live-crawler-report');
const { crawlWithBrowser } = require('../src/modules/live-crawler-browser-engine');
const { crawlWithHttp } = require('../src/modules/live-crawler-http-engine');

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
  const base = await listen((req, res) => { requested.push(req.url); handler(req, res); });
  const checks = [];
  const projectRoot = makeTempDir('gt-crawl-polite-review-');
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
    checks, requested,
    data: JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8')),
    report: fs.readFileSync(path.join(dir, file.replace('.json', '.md')), 'utf-8'),
  };
}

const site = (pages, robots) => (req, res) => {
  if (req.url === '/robots.txt') {
    if (robots === undefined) { res.writeHead(404); return res.end('no'); }
    res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(robots);
  }
  if (pages[req.url] === undefined) { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end('x'); }
  res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(pages[req.url]);
};

// A playwright stand-in: records every goto; the home page links to /private/x and /pricing.
function fakePlaywright(gotos) {
  const page = {
    on() {}, url: () => 'http://x.test/',
    goto: async (u) => { gotos.push(new URL(u).pathname); return { status: () => 200, request: () => ({ timing: () => ({ responseStart: 3 }) }), headers: () => ({}) }; },
    content: async () => html('Home'), title: async () => 'Home',
    evaluate: async (fn, arg) => (arg === 'http://x.test/' ? ['http://x.test/private/x', 'http://x.test/pricing'] : []),
  };
  const context = { newPage: async () => page, route: async () => {}, addCookies: async () => {} };
  return { chromium: { launch: async () => ({ newContext: async () => context, close: async () => {} }) } };
}
const browserCtx = (extra) => ({
  baseUrl: 'http://x.test/', maxPages: 5, timeout: 1000, pageTimeout: 1000, checkExternal: false,
  visited: new Set(), pages: [], errors: [], brokenLinks: [], brokenImages: [], queue: ['http://x.test/'], redirects: [],
  timedOutPages: [], rateLimited: [], guard: null, auth: undefined, ...extra,
});

describe('browser engine wiring (no Chromium)', () => {
  it('robots.txt reaches the policy even when no policy is passed: the Disallowed page is never loaded', async () => {
    const gotos = [];
    await crawlWithBrowser(fakePlaywright(gotos), browserCtx({ robots: parseRobots('User-agent: *\nDisallow: /private/\n') }));
    assert.ok(!gotos.includes('/private/x'));
    assert.ok(gotos.includes('/pricing'), 'control: the allowed page was');
  });

  it('control: with no robots both pages load', async () => {
    const gotos = [];
    await crawlWithBrowser(fakePlaywright(gotos), browserCtx({}));
    assert.ok(gotos.includes('/private/x') && gotos.includes('/pricing'));
  });

  it('the report says Chromium sub-resources are not checked; the HTTP engine says nothing of the kind', () => {
    const lines = notFetchedLines({ politeness: { browserSubresources: 'not checked: Chromium loads a page\'s scripts, images and XHR itself' } });
    assert.match(lines[0], /^browser engine: not checked: Chromium loads/);
    assert.deepStrictEqual(notFetchedLines({ politeness: { browserSubresources: null } }), []);
  });
});

describe('skips and the page budget', () => {
  it('6 disallowed links with maxPages 4 still check 4 real pages', async () => {
    const dis = [1, 2, 3, 4, 5, 6].map((n) => `<a href="/private/${n}">x</a>`).join(' ');
    const pages = { '/': html('Home', `${dis} <a href="/p1">x</a> <a href="/p2">x</a> <a href="/p3">x</a>`), '/p1': html('P1'), '/p2': html('P2'), '/p3': html('P3') };
    const r = await crawl(site(pages, 'User-agent: *\nDisallow: /private/\n'), { maxPages: 4 });
    assert.strictEqual(r.data.pagesScanned, 4);
    assert.strictEqual(r.data.politeness.robotsSkippedPages, 6);
    for (let n = 1; n <= 6; n += 1) assert.ok(!r.requested.includes(`/private/${n}`));
  });
});

describe('an honest label', () => {
  it('a clean crawl that skipped URLs is ALL CLEAR (N URLs not fetched: ...); one that skipped none is plain ALL CLEAR', async () => {
    const skipped = await crawl(site({ '/': html('Home', '<a href="/private/a">x</a> <a href="/logout">o</a>') }, 'User-agent: *\nDisallow: /private/\n'));
    assert.strictEqual(crawlResultLabel(skipped.data), 'ALL CLEAR (2 URLs not fetched: robots.txt / sensitive auth)');
    assert.match(skipped.report, /## RESULT: ALL CLEAR \(2 URLs not fetched: robots\.txt \/ sensitive auth\)/);
    const clean = await crawl(site({ '/': html('Home') }));
    assert.strictEqual(crawlResultLabel(clean.data), 'ALL CLEAR');
    assert.match(clean.report, /## RESULT: ALL CLEAR\n/);
  });

  it('skips stay out of the not-checked share: they never turn ALL CLEAR into a failing label', () => {
    const data = { pagesScanned: 3, errors: [], brokenLinks: [], brokenImages: [], politeness: { robotsSkippedPages: 40, sensitiveAuthSkipped: 0 } };
    assert.match(crawlResultLabel(data), /^ALL CLEAR \(40 URLs/);
    assert.strictEqual(crawlResultLabel({ ...data, errors: [{ type: 'x' }] }), 'ISSUES FOUND', 'control: a real error still wins');
  });
});

describe('pages, assets and links are counted apart', () => {
  it('a disallowed asset is not requested and is reported as "not checked", never as a page', async () => {
    const pages = { '/': html('Home', '<img src="/private/a.png"><img src="/ok.png"><script src="/private/a.js"></script><a href="/private/page">x</a>') };
    const r = await crawl(site(pages, 'User-agent: *\nDisallow: /private/\n'));
    assert.ok(!r.requested.includes('/private/a.png') && !r.requested.includes('/private/a.js'));
    assert.ok(r.requested.includes('/ok.png'), 'control: an allowed asset is checked');
    assert.strictEqual(r.data.politeness.robotsSkippedPages, 1, 'pages mean pages only');
    assert.strictEqual(r.data.politeness.robotsSkippedAssets, 2);
    assert.match(r.report, /# Not fetched: 1 page not fetched \(robots\.txt Disallow\)/);
    assert.match(r.report, /# Not fetched: 2 assets not checked: robots\.txt Disallow/);
    assert.ok(r.checks.some((c) => c.name === 'crawl:assets-not-checked' && /2 assets not checked: robots\.txt Disallow/.test(c.details.message)));
    assert.ok(buildCrawlFindings(r.data).some((f) => f.type === 'assets-not-checked'));
  });

  it('the policy counts by kind', () => {
    const policy = createPolicy({ baseUrl: 'http://x.test/', robots: parseRobots('User-agent: *\nDisallow: /p/\n') });
    policy.check('http://x.test/p/1');
    policy.check('http://x.test/p/a.png', { kind: 'image' });
    policy.check('http://x.test/logout', { kind: 'external-link' });
    const s = policy.summary();
    assert.deepStrictEqual([s.robotsSkippedPages, s.robotsSkippedAssets, s.robotsSkippedLinks, s.sensitiveAuthSkippedLinks], [1, 1, 0, 1]);
  });
});

describe('the time budget', () => {
  it('politeness waits stop at their per-crawl cap and the cap is reported; a fresh crawl starts uncapped', async () => {
    helpers._resetBackoff();
    helpers.setPolitenessBudget(300);
    const base = await listen((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html('x')); });
    helpers.setHostPacing(base, 1000);
    const meter = createMeter();
    for (const u of ['/a', '/b', '/c']) await helpers.fetchPage(`${base}${u}`, 5000, undefined, null, meter);
    // The budget's own ledger of the waits it granted (deterministic); meter.politenessMs is the
    // measured sleep, which a busy runner stretches past the cap.
    assert.ok(helpers.politenessBudgetState().usedMs <= 300, `waits stopped at the cap, granted ${helpers.politenessBudgetState().usedMs}ms`);
    assert.ok(meter.politenessMs > 0, 'the control: some politeness wait did happen');
    assert.strictEqual(helpers.politenessBudgetState().hit, true);
    assert.deepStrictEqual(notFetchedLines({ politeness: { politenessBudget: helpers.politenessBudgetState() } }).length, 1);
    helpers._resetBackoff();
    assert.strictEqual(helpers.politenessBudgetState().hit, false);
  });

  const httpCtx = (base, extra) => ({
    baseUrl: `${base}/`, maxPages: 5, timeout: 2000, pageTimeout: 2000, checkExternal: false, slowThresholdMs: 99999,
    visited: new Set(), pages: [], errors: [], brokenLinks: [], brokenImages: [], redirects: [], queue: [`${base}/`],
    brokenScripts: [], brokenStylesheets: [], missingMetaDescription: [], missingCanonical: [], slowPages: [], anchorMissingId: [],
    titlesByUrl: new Map(), timedOutPages: [], offSiteRedirects: [], ...extra,
  });
  const pageWithImages = { '/': html('Home', '<img src="/a.png"><img src="/b.png"><script src="/s.js"></script>') };

  it('asset checks inside a page stop when the crawl deadline has passed, and are counted', async () => {
    helpers._resetBackoff();
    const requested = [];
    const base = await listen((req, res) => { requested.push(req.url); site(pageWithImages)(req, res); });
    const subrequestsNotRun = { count: 0 };
    await crawlWithHttp(httpCtx(base, { crawlDeadlineTs: Date.now() - 1, subrequestsNotRun }));
    assert.deepStrictEqual(requested, ['/'], 'only the first page was requested');
    assert.strictEqual(subrequestsNotRun.count, 3);
  });

  it('control: with time in hand every asset is checked and none is counted as cut', async () => {
    helpers._resetBackoff();
    const requested = [];
    const base = await listen((req, res) => { requested.push(req.url); site(pageWithImages)(req, res); });
    const subrequestsNotRun = { count: 0 };
    await crawlWithHttp(httpCtx(base, { crawlDeadlineTs: Date.now() + 60000, subrequestsNotRun }));
    assert.ok(requested.includes('/a.png') && requested.includes('/b.png') && requested.includes('/s.js'));
    assert.strictEqual(subrequestsNotRun.count, 0);
  });
});

describe('sensitive matching: plural and token forms fire; bare article segments stay quiet', () => {
  it('fires', () => {
    for (const p of ['/password_resets/abc123/edit', '/reset/abc123', '/account/confirm?token=abc', '/session/destroy',
      '/users/confirmation?confirmation_token=x', '/blog/verify?token=abc', '/verify', '/login/2fa', '/logout']) {
      assert.ok(sensitiveAuthId(`https://x.test${p}`), `${p} should be sensitive`);
    }
  });
  it('stays quiet (control)', () => {
    for (const p of ['/blog/verify', '/docs/otp', '/blog/mfa', '/docs/reset/css', '/docs/confirm', '/blog/two-factor', '/login', '/pricing']) {
      assert.strictEqual(sensitiveAuthId(`https://x.test${p}`), null, `${p} should be fetched`);
    }
  });
});
