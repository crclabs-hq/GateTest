'use strict';

// The SEO checks that only matter for an indexable page (missing canonical, duplicate
// titles, missing meta description) are skipped on a page that is noindex (meta or
// X-Robots-Tag) or robots.txt-disallowed, and still fire on an indexable page.
// Everything runs against a local stub server; no real site is ever requested.
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { makeTempDir } = require('./helpers/tmp-dir');
const LiveCrawlerModule = require('../src/modules/live-crawler');
const { classifyIndexability } = require('../src/modules/live-crawler-indexability');

const servers = [];
after(() => { for (const s of servers) s.close(); });

const FILLER = 'plenty of visible text here so the blank-page check stays quiet, and then some more of it';
const html = ({ title = 'T', head = '', links = [] } = {}) =>
  `<html><head><title>${title}</title>${head}</head><body>${FILLER} ${links.map((l) => `<a href="${l}">x</a>`).join(' ')}</body></html>`;

/** Serve `routes` (url -> {status?, headers?, body}) plus robots.txt (undefined: 404) and crawl it. Resolves to the checks raised. */
async function crawl(routes, robotsTxt, robotsStatus) {
  const server = http.createServer((req, res) => {
    const path = req.url;
    if (path === '/robots.txt') {
      if (robotsStatus) { res.writeHead(robotsStatus); return res.end('x'); }
      if (robotsTxt === undefined) { res.writeHead(404); return res.end('no'); }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end(robotsTxt);
    }
    const r = routes[path];
    if (!r) { res.writeHead(404, { 'Content-Type': 'text/html' }); return res.end(html({ title: 'Nope' })); }
    res.writeHead(r.status || 200, { 'Content-Type': 'text/html', ...(r.headers || {}) });
    return res.end(r.body);
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const checks = [];
  const result = { addCheck: (name, passed, details) => checks.push({ name, passed, details }) };
  const config = {
    projectRoot: makeTempDir('gt-crawl-index-'),
    getModuleConfig: () => ({
      url: `http://127.0.0.1:${server.address().port}/`,
      maxPages: 20, timeout: 5000, browser: false,
      checkExternal: false, checkSitemap: false, checkRobotsTxt: false, checkFavicon: false,
    }),
    get: () => undefined,
  };
  await new LiveCrawlerModule().run(result, config);
  return checks;
}
const named = (checks, n) => checks.find((c) => c.name === n);
const canonicalUrls = (checks) => ((named(checks, 'crawl:missing-canonical') || { details: { details: [] } }).details.details)
  .map((d) => d.url.replace(/^http:\/\/127\.0\.0\.1:\d+/, ''));
const root = (paths) => ({ body: html({ title: 'Home', head: '<link rel="canonical" href="/">', links: paths }) });

describe('crawl: indexability gates the indexable-only SEO checks', () => {
  it('meta noindex with no canonical is quiet; an indexable page with no canonical fires', async () => {
    const checks = await crawl({
      '/': root(['/private', '/public']),
      '/private': { body: html({ title: 'Private', head: '<meta name="robots" content="noindex, nofollow">' }) },
      '/public': { body: html({ title: 'Public' }) },
    });
    assert.deepStrictEqual(canonicalUrls(checks), ['/public']);
  });

  it('X-Robots-Tag noindex with no canonical is quiet; the same page without the header fires', async () => {
    const checks = await crawl({
      '/': root(['/hdr', '/plain']),
      '/hdr': { headers: { 'X-Robots-Tag': 'noindex' }, body: html({ title: 'Hdr' }) },
      '/plain': { body: html({ title: 'Plain' }) },
    });
    assert.deepStrictEqual(canonicalUrls(checks), ['/plain']);
  });

  it('a robots.txt-disallowed path is quiet; an allowed path fires', async () => {
    const checks = await crawl({
      '/': root(['/settings/keys', '/about']),
      '/settings/keys': { body: html({ title: 'Keys' }) },
      '/about': { body: html({ title: 'About' }) },
    }, 'User-agent: *\nDisallow: /settings\n');
    assert.deepStrictEqual(canonicalUrls(checks), ['/about']);
  });

  it('duplicate titles across noindex pages are quiet; across indexable pages they fire', async () => {
    const dupNoindex = await crawl({
      '/': root(['/a', '/b']),
      '/a': { body: html({ title: 'Sign in', head: '<meta name="robots" content="noindex">' }) },
      '/b': { body: html({ title: 'Sign in', head: '<meta name="robots" content="noindex">' }) },
    });
    assert.strictEqual(named(dupNoindex, 'crawl:duplicate-titles'), undefined);
    const dupIndexable = await crawl({
      '/': root(['/a', '/b']),
      '/a': { body: html({ title: 'Same', head: '<link rel="canonical" href="/a">' }) },
      '/b': { body: html({ title: 'Same', head: '<link rel="canonical" href="/b">' }) },
    });
    assert.ok(named(dupIndexable, 'crawl:duplicate-titles'), 'positive control: duplicates across indexable pages fire');
  });

  it('pages that redirect to a noindex login are judged as /login, not as the requested URL', async () => {
    const login = { body: html({ title: 'Sign in', head: '<meta name="robots" content="noindex">' }) };
    const checks = await crawl({
      '/': root(['/import', '/settings/x', '/login']),
      '/login': login,
      '/import': { status: 302, headers: { Location: '/login?redirect=/import' }, body: '' },
      '/settings/x': { status: 302, headers: { Location: '/login?redirect=/settings/x' }, body: '' },
      '/login?redirect=/import': login,
      '/login?redirect=/settings/x': login,
    });
    assert.strictEqual(named(checks, 'crawl:missing-canonical'), undefined);
    assert.strictEqual(named(checks, 'crawl:duplicate-titles'), undefined);
    const skip = named(checks, 'crawl:seo-indexability');
    assert.ok(skip, 'the skip is reported, not silent');
    assert.match(skip.details.message, /3 page\(s\) skipped \(noindex or robots-disallowed\)/);
  });

  it('an indexable login with no canonical is attributed to /login, never to the requested URL', async () => {
    const checks = await crawl({
      '/': root(['/import']),
      '/import': { status: 302, headers: { Location: '/login' }, body: '' },
      '/login': { body: html({ title: 'Sign in' }) },
    });
    assert.deepStrictEqual(canonicalUrls(checks), ['/login']);
  });

  it('a noindex meta inside a comment, script, style or noscript does not make an indexable page non-indexable', async () => {
    const decoys = [
      '<!-- <meta name="robots" content="noindex"> -->',
      '<script>var s=\'<meta name="robots" content="noindex">\'</script>',
      '<noscript><meta name="robots" content="noindex"></noscript>',
      '<template><meta name="robots" content="noindex"></template>',
    ];
    const checks = await crawl({
      '/': root(decoys.map((_, i) => `/d${i}`)),
      ...Object.fromEntries(decoys.map((d, i) => [`/d${i}`, { body: html({ title: `D${i}`, head: d }) }])),
    });
    assert.deepStrictEqual(canonicalUrls(checks), decoys.map((_, i) => `/d${i}`), 'positive control: all four still fire');
    assert.strictEqual(named(checks, 'crawl:seo-indexability'), undefined);
  });

  it('an off-site redirect gets no SEO findings and is reported by the off-site check', async () => {
    const checks = await crawl({
      '/': root(['/away']),
      '/away': { status: 302, headers: { Location: 'http://127.0.0.2:9/x' }, body: '' },
    });
    assert.deepStrictEqual(canonicalUrls(checks), []);
    assert.ok(named(checks, 'crawl:off-site-redirect'));
  });

  it('robots.txt unreachable is said, not assumed allowed', async () => {
    const checks = await crawl({ '/': { body: html({ title: 'Home' }) } }, undefined, 500);
    assert.match(named(checks, 'crawl:robots-txt:not-checked').details.message, /HTTP 500/);
  });
});

describe('classifyIndexability: unit controls', () => {
  const base = { url: '/p', body: '<html></html>', headers: {}, robots: null };
  it('a real meta in <head> beside a commented decoy is still non-indexable', () => {
    const body = '<head><!-- x --><meta name="robots" content="noindex"></head>';
    assert.deepStrictEqual(classifyIndexability({ ...base, body }).reasons, ['meta-noindex']);
  });
  it('quiet for a plain page; each signal alone makes a page non-indexable', () => {
    assert.deepStrictEqual(classifyIndexability(base), { indexable: true, reasons: [] });
    assert.deepStrictEqual(classifyIndexability({ ...base, body: '<meta content="NoIndex" name="Robots">' }).reasons, ['meta-noindex']);
    assert.deepStrictEqual(classifyIndexability({ ...base, body: '<meta name="googlebot" content="none">' }).reasons, ['meta-noindex']);
    assert.deepStrictEqual(classifyIndexability({ ...base, headers: { 'x-robots-tag': 'noarchive, noindex' } }).reasons, ['x-robots-tag']);
    assert.deepStrictEqual(classifyIndexability({ ...base, headers: { 'x-robots-tag': 'googlebot: noindex' } }).reasons, ['x-robots-tag']);
  });
  it('index-friendly directives and other bots do not make a page non-indexable', () => {
    assert.strictEqual(classifyIndexability({ ...base, body: '<meta name="robots" content="index, follow">' }).indexable, true);
    assert.strictEqual(classifyIndexability({ ...base, body: '<meta name="description" content="noindex">' }).indexable, true);
    assert.strictEqual(classifyIndexability({ ...base, headers: { 'x-robots-tag': 'bingbot: noindex' } }).indexable, true);
    assert.strictEqual(classifyIndexability({ ...base, headers: { 'x-robots-tag': 'unavailable_after: 25 Jun 2030 15:00:00 PST' } }).indexable, true);
  });
});
