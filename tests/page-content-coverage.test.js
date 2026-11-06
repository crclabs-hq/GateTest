'use strict';

/**
 * Page content coverage: a scan must say when it graded a shell.
 * Defect: scan_url gave a client-rendered viewer page 96/100 (A) because the
 * real site loads into an iframe by script. Control pairs: the shell is not
 * inspected and carries no A; a static page grades as before; srcdoc and
 * same-origin static iframes are inlined and scanned; cross-origin is not.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { assessPageContent, resolvePageContent } = require('../src/core/page-content-coverage');
const { computeHealthScore } = require('../website/app/lib/health-score');
const { gradeScan } = require('../website/app/lib/site-grade');

const FIX = path.join(__dirname, 'fixtures', 'page-content');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const TEXT = '<p>Real paragraph of page content that a visitor reads.</p>'.repeat(8);
const STATIC_PAGE = `<!doctype html><html lang="en"><head><title>T</title></head><body><main><h1>Hello</h1>${TEXT}</main><script src="/a.js"></script></body></html>`;

describe('assessPageContent', () => {
  it('the Zoobicon share shell (content loaded by script) is not inspected', () => {
    const a = assessPageContent(read('zoobicon-share-shell.html'));
    assert.equal(a.inspected, false);
    assert.equal(a.kind, 'client-rendered-shell');
    assert.match(a.reason, /Loading shared build/);
  });

  it('control: the generated sites and a static page are inspected', () => {
    for (const f of ['VZ2MN4BNQ3.html', '63B28USPG7.html', '9TK9CCBCZJ.html']) {
      assert.equal(assessPageContent(read(f)).inspected, true, f);
    }
    assert.equal(assessPageContent(STATIC_PAGE).inspected, true);
  });

  it('an empty mount point with scripts is a shell; the same mount with content is not', () => {
    assert.equal(assessPageContent('<html><body><div id="root"></div><script src="/b.js"></script></body></html>').inspected, false);
    assert.equal(assessPageContent(`<html><body><div id="root"><main>${TEXT}</main></div><script src="/b.js"></script></body></html>`).inspected, true);
  });

  it('an iframe-only body is dominant; an iframe beside real content is not', () => {
    assert.equal(assessPageContent('<body><iframe src="/x.html"></iframe></body>').dominantIframe, true);
    assert.equal(assessPageContent(`<body><main>${TEXT}<iframe src="https://video.example/e"></iframe></main></body>`).dominantIframe, false);
  });
});

describe('resolvePageContent', () => {
  let server;
  let base;
  before(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/frame.html') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><html><body><main><h1>Inner</h1>${TEXT}<img src="/i.png"></main></body></html>`);
      } else if (req.url === '/shell-frame.html') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><body><main>Loading…</main><script src="/s.js"></script></body></html>');
      } else if (req.url === '/redirect.html') {
        res.writeHead(302, { location: `http://localhost:${server.address().port}/frame.html` });
        res.end();
      } else if (req.url === '/big.html') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<html><body><main>${'x'.repeat(1024 * 1024 + 10)}</main></body></html>`);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise((r) => server.close(r)));

  const page = (html) => ({ url: `${base}/`, status: 200, headers: new Headers(), html });
  const opts = { allowPrivateNetwork: true, timeoutMs: 2000 };

  it('the shell fixture resolves to not inspected, html unchanged', async () => {
    const html = read('zoobicon-share-shell.html');
    const r = await resolvePageContent(page(html), opts);
    assert.equal(r.coverage.inspected, false);
    assert.equal(r.livePage.html, html);
  });

  it('control: a static page resolves inspected, same object', async () => {
    const p = page(STATIC_PAGE);
    const r = await resolvePageContent(p, opts);
    assert.equal(r.coverage.inspected, true);
    assert.equal(r.livePage, p);
  });

  it('a srcdoc iframe page has its srcdoc content scanned', async () => {
    const inner = `<html><body><main><h1>Doc</h1>${TEXT}</main></body></html>`.replace(/"/g, '&quot;');
    const r = await resolvePageContent(page(`<html><body><iframe srcdoc="${inner}"></iframe></body></html>`), opts);
    assert.equal(r.coverage.inspected, true);
    assert.equal(r.coverage.inlinedIframes, 1);
    assert.match(r.livePage.html, /<h1>Doc<\/h1>/);
    assert.doesNotMatch(r.livePage.html, /<iframe/);
  });

  it('a same-origin static iframe is fetched and scanned', async () => {
    const r = await resolvePageContent(page('<html><body><iframe src="/frame.html"></iframe></body></html>'), opts);
    assert.equal(r.coverage.inspected, true);
    assert.match(r.livePage.html, /<h1>Inner<\/h1>/);
  });

  it('a cross-origin iframe is not inspected (and not fetched)', async () => {
    const r = await resolvePageContent(page('<html><body><iframe src="https://other.example/embed"></iframe></body></html>'), opts);
    assert.equal(r.coverage.inspected, false);
    assert.equal(r.coverage.kind, 'iframe-cross-origin');
  });

  it('an iframe with no src (filled by script) and an iframe whose page is itself a shell are not inspected', async () => {
    const empty = await resolvePageContent(page('<html><body><iframe id="viewer"></iframe></body></html>'), opts);
    assert.equal(empty.coverage.inspected, false);
    assert.equal(empty.coverage.kind, 'iframe-js-loaded');
    const nested = await resolvePageContent(page('<html><body><iframe src="/shell-frame.html"></iframe></body></html>'), opts);
    assert.equal(nested.coverage.inspected, false);
  });

  it('a same-origin iframe that redirects to another origin is not inspected, not inlined', async () => {
    const r = await resolvePageContent(page('<html><body><iframe src="/redirect.html"></iframe></body></html>'), opts);
    assert.equal(r.coverage.inspected, false);
    assert.equal(r.coverage.kind, 'iframe-cross-origin');
    assert.doesNotMatch(r.livePage.html, /Inner/);
  });

  it('an oversize iframe body is cut off at the cap and not inspected', async () => {
    const r = await resolvePageContent(page('<html><body><iframe src="/big.html"></iframe></body></html>'), opts);
    assert.equal(r.coverage.inspected, false);
    assert.equal(r.coverage.kind, 'iframe-too-large');
  });

  it('the SSRF guard still applies: loopback is refused unless explicitly allowed', async () => {
    const r = await resolvePageContent(page('<html><body><iframe src="/frame.html"></iframe></body></html>'), { timeoutMs: 2000 });
    assert.equal(r.coverage.inspected, false);
    assert.equal(r.coverage.kind, 'iframe-unreachable');
  });
});

describe('unread iframe bodies are released', () => {
  const pageAt = (html) => ({ url: 'https://site.example/', status: 200, headers: new Headers(), html });
  const frameDoc = '<html><body><iframe src="/f.html"></iframe></body></html>';
  const stub = (answers) => {
    const cancels = [];
    const fetchImpl = async (url) => {
      const a = answers(String(url));
      const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(a.text || '')); if (!a.open) c.close(); }, cancel() { cancels.push(String(url)); } });
      return new Response(body, { status: a.status, headers: a.headers });
    };
    return { fetchImpl, cancels };
  };
  const run = (fetchImpl) => resolvePageContent(pageAt(frameDoc), { fetchImpl, timeoutMs: 2000, validate: async () => ({ ok: true }) });

  it('a redirect to another origin cancels the unread body', async () => {
    const { fetchImpl, cancels } = stub((u) => (u === 'https://site.example/f.html'
      ? { status: 302, headers: { location: 'https://other.example/x.html' } }
      : { status: 200, headers: { 'content-type': 'text/html' }, text: '<html>x</html>', open: true }));
    const r = await run(fetchImpl);
    assert.equal(r.coverage.kind, 'iframe-cross-origin');
    assert.ok(cancels.includes('https://other.example/x.html'), 'final body cancelled');
  });

  it('a non-HTML answer cancels the unread body', async () => {
    const { fetchImpl, cancels } = stub(() => ({ status: 200, headers: { 'content-type': 'application/pdf' }, text: '%PDF', open: true }));
    const r = await run(fetchImpl);
    assert.equal(r.coverage.kind, 'iframe-unreachable');
    assert.deepEqual(cancels, ['https://site.example/f.html']);
  });

  it('control: a same-origin HTML answer is read and not cancelled', async () => {
    const { fetchImpl, cancels } = stub(() => ({ status: 200, headers: { 'content-type': 'text/html' }, text: `<html><body><main><h1>Inner</h1>${TEXT}<img src="/i.png"></main></body></html>` }));
    const r = await run(fetchImpl);
    assert.equal(r.coverage.inspected, true);
    assert.match(r.livePage.html, /<h1>Inner<\/h1>/);
    assert.deepEqual(cancels, []);
  });
});

describe('grades never carry an A for uninspected content', () => {
  const tls = { status: 'ok', protocol: 'TLSv1.3', authorized: true, authorizationError: null, daysToExpiry: 60 };
  const headers = new Headers({
    'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
    'strict-transport-security': 'max-age=31536000',
    'x-content-type-options': 'nosniff',
    'content-type': 'text/html',
    'content-encoding': 'br',
  });
  const scan = (html, extra = {}) => gradeScan({ results: [], livePage: { url: 'https://x.example/', status: 200, headers, html, timing: { ttfbMs: 100, totalMs: 120 } }, tls, targetUrl: 'https://x.example/', ...extra });

  it('health score: 100 with no findings is an A; with content not inspected it is capped below A and says why', () => {
    assert.equal(computeHealthScore([], undefined, { inspected: true }).grade, 'A');
    const h = computeHealthScore([], undefined, { inspected: false, reason: 'loaded by script' });
    assert.ok(h.score < 90 && h.grade !== 'A');
    assert.match(h.summary, /NOT inspected/);
    assert.equal(h.contentCoverage.inspected, false);
  });

  it('site grade: the shell is capped below A with a content note; a static page is not', () => {
    const shell = scan(read('zoobicon-share-shell.html'));
    assert.notEqual(shell.grade, 'A');
    assert.equal(shell.contentCoverage.inspected, false);
    assert.ok(shell.score <= 89);
    assert.match(shell.summary, /content was not inspected/);
    const ok = scan(STATIC_PAGE);
    assert.equal(ok.contentCoverage, undefined);
    assert.equal(assessPageContent(STATIC_PAGE).inspected, true);
  });

  it('site grade: an unresolved iframe-only page (stream route) is not inspected; an explicit inspected coverage wins', () => {
    const frameOnly = '<html><body><iframe src="/x.html"></iframe></body></html>';
    assert.equal(scan(frameOnly).contentCoverage.inspected, false);
    assert.equal(scan(frameOnly, { contentCoverage: { inspected: true } }).contentCoverage, undefined);
  });
});

describe('the pure half stays browser-safe (client bundle)', () => {
  it('page-content-assess.js and site-grade.js require no Node built-ins or guarded-fetch', () => {
    for (const f of ['src/core/page-content-assess.js', 'website/app/lib/site-grade.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
      assert.doesNotMatch(src, /require\(['"](node:)?(net|dns|http|https|fs|child_process)['"]\)/, f);
      assert.doesNotMatch(src, /require\([^)]*(guarded-fetch|ssrf-guard|page-content-coverage)/, f);
    }
  });
});
