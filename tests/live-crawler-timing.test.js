'use strict';

// Per-page TTFB / status / bytes / 429 are recorded in the crawl output, with a summary
// that shows where the wall-clock went. Local stub server only.
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { makeTempDir } = require('./helpers/tmp-dir');
const LiveCrawlerModule = require('../src/modules/live-crawler');
const helpers = require('../src/modules/live-crawler-http-helpers');
const { createMeter, summariseTiming, timingLine } = require('../src/modules/live-crawler-timing');
const { generateFeedbackReport } = require('../src/modules/live-crawler-report');

const servers = [];
after(() => { for (const s of servers) s.close(); helpers._hostDelayMs.clear(); });

const FILLER = 'plenty of visible text here so the blank-page check stays quiet, and then some more of it';
const page = (title, links = []) =>
  `<html><head><title>${title}</title><link rel="canonical" href="/"></head><body>${FILLER} ${links.map((l) => `<a href="${l}">x</a>`).join(' ')}</body></html>`;

async function crawlStub(handler) {
  helpers._hostDelayMs.clear();
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const checks = [];
  const result = { addCheck: (name, passed, details) => checks.push({ name, passed, details }) };
  const projectRoot = makeTempDir('gt-crawl-timing-');
  const config = {
    projectRoot,
    getModuleConfig: () => ({
      url: `http://127.0.0.1:${server.address().port}/`,
      maxPages: 10, timeout: 5000, browser: false,
      checkExternal: false, checkSitemap: false, checkRobotsTxt: false, checkFavicon: false,
    }),
    get: () => undefined,
  };
  await new LiveCrawlerModule().run(result, config);
  return { checks, projectRoot };
}

describe('crawl timing', () => {
  it('records numeric status / TTFB / total / bytes per page and a 429 with its Retry-After', async () => {
    const { projectRoot } = await crawlStub((req, res) => {
      if (req.url === '/limited') { res.writeHead(429, { 'Retry-After': '0' }); return res.end('slow down'); }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(req.url === '/' ? page('Home', ['/ok', '/limited']) : page(req.url));
    });
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = path.join(projectRoot, '.gatetest', 'reports');
    const file = fs.readdirSync(dir).find((f) => /^crawl-feedback\..*\.json$/.test(f));
    const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8'));
    const timing = data.timing;
    assert.ok(timing.http429 >= 3, `429s counted (initial + 2 retries), got ${timing.http429}`);
    assert.ok(timing.retryAfterSeen.includes('0'));
    for (const k of ['totalCrawlMs', 'medianTtfbMs', 'p95TtfbMs', 'pages']) assert.strictEqual(typeof timing[k], 'number', k);
    for (const k of ['pageNetwork', 'subrequestNetwork', 'politenessDelay', 'retryAfterWait', 'other']) {
      assert.strictEqual(typeof timing.breakdownMs[k], 'number', k);
    }
    assert.ok(timing.breakdownMs.politenessDelay > 0, 'the politeness delay after a 429 is surfaced, not hidden');

    assert.strictEqual(data.pageTimings.length, 3);
    for (const p of data.pageTimings) {
      assert.strictEqual(typeof p.status, 'number');
      assert.strictEqual(typeof p.ttfbMs, 'number');
      assert.strictEqual(typeof p.totalMs, 'number');
      assert.ok(p.bytes > 0);
    }
    const limited = data.pageTimings.find((p) => p.url.endsWith('/limited'));
    assert.strictEqual(limited.status, 429);
    assert.strictEqual(limited.rateLimited.http429, 3);
    assert.deepStrictEqual(limited.rateLimited.retryAfter, ['0', '0', '0']);
    const ok = data.pageTimings.find((p) => p.url.endsWith('/ok'));
    assert.strictEqual(ok.rateLimited, null, 'control: a page that was not limited records no 429');
    assert.match(fs.readFileSync(path.join(dir, file.replace('.json', '.md')), 'utf-8'), /# Timing: 3 page\(s\)/);
  });

  it('a Retry-After wait is attributed to Retry-After, not to the network', async () => {
    helpers._hostDelayMs.clear();
    let hits = 0;
    const server = http.createServer((req, res) => {
      hits += 1;
      if (hits === 1) { res.writeHead(429, { 'Retry-After': '1' }); return res.end('x'); }
      res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page('ok'));
    });
    servers.push(server);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const meter = createMeter();
    const res = await helpers.fetchPage(`http://127.0.0.1:${server.address().port}/`, 5000, undefined, null, meter);
    assert.strictEqual(res.status, 200);
    assert.ok(meter.retryAfterMs >= 900, `waited ~1s on Retry-After, got ${meter.retryAfterMs}`);
    // Relative, not absolute: the ~1 s wait must not be inside the network figure, so the network
    // time stays below the wait it would otherwise have swallowed.
    assert.ok(meter.networkMs < meter.retryAfterMs, `network time excludes the wait, got ${meter.networkMs} against a ${meter.retryAfterMs} ms wait`);
    assert.strictEqual(meter.http429, 1);
    helpers._hostDelayMs.clear();
  });

  it('summary maths: median and p95 TTFB, and the buckets add up to no more than the total', () => {
    const pageMeter = createMeter();
    pageMeter.networkMs = 400; pageMeter.politenessMs = 100; pageMeter.retryAfterMs = 50;
    const subMeter = createMeter();
    subMeter.politenessMs = 20;
    const timings = [10, 20, 30, 40, 1000].map((t) => ({ ttfbMs: t }));
    const s = summariseTiming({ totalCrawlMs: 1000, pageTimings: timings, pageMeter, subMeter, subrequestWallMs: 220 });
    assert.strictEqual(s.medianTtfbMs, 30);
    assert.strictEqual(s.p95TtfbMs, 1000);
    const b = s.breakdownMs;
    assert.strictEqual(b.subrequestNetwork, 200);
    assert.strictEqual(b.pageNetwork + b.subrequestNetwork + b.politenessDelay + b.retryAfterWait + b.other, 1000);
    assert.match(timingLine(s), /TTFB median 30ms, p95 1000ms/);
    const empty = summariseTiming({ totalCrawlMs: 5, pageTimings: [], pageMeter: createMeter(), subMeter: createMeter(), subrequestWallMs: 0 });
    assert.strictEqual(empty.medianTtfbMs, null, 'no pages: null, never a fabricated 0');
  });

  it('the report states how many pages the indexability checks skipped', () => {
    const projectRoot = makeTempDir('gt-crawl-timing-report-');
    const { mdPath } = generateFeedbackReport({ projectRoot }, {
      baseUrl: 'http://example.test/', pagesScanned: 2, errors: [], brokenLinks: [], brokenImages: [],
      timedOutPages: [], warnings: [], crawlElapsedMs: 10,
      indexability: { skippedPages: 11 },
    });
    assert.match(require('node:fs').readFileSync(mdPath, 'utf-8'), /SEO indexability checks: 11 pages skipped \(noindex or robots-disallowed\)/);
  });
});
