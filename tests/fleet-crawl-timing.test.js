'use strict';

// The fleet result carries what the crawl measured and what it chose not to request: timing,
// the 429 URLs with their Retry-After, robots-skipped pages and sensitive auth URLs skipped.
// The summary markdown prints them. A crawl that printed none says "NOT REPORTED", never zero.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const lib = require('../scripts/ops/fleet-crawl-lib');
const { renderSummary } = require('../scripts/ops/fleet-crawl-summary');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest.js');
const servers = [];
after(() => { for (const s of servers) s.close(); });

const TIMING = {
  totalCrawlMs: 4200, pages: 3, medianTtfbMs: 120, p95TtfbMs: 480, http429: 3,
  http429Urls: [{ url: 'https://x.test/api/x', status: 429, retryAfter: '5' }],
  breakdownMs: { pageNetwork: 900, subrequestNetwork: 1200, politenessDelay: 500, retryAfterWait: 1000, other: 600 },
};
const doc = (extra = {}) => ({ pagesScanned: 3, findings: [], result: 'ALL CLEAR', timing: TIMING,
  politeness: { robotsSkipped: [{ url: 'https://x.test/p' }, { url: 'https://x.test/q' }], sensitiveAuthSkipped: 4 }, ...extra });
const crawlRun = (d) => ({ status: 'ran', exitCode: 0, doc: d, durationMs: 5, target: 'https://x.test' });

function resultFor(crawlDoc) {
  const target = { name: 'x', url: 'https://x.test' };
  const slot = lib.newPlatform(target);
  slot.probe = { state: 'clean', miss: false, findings: [] };
  slot.crawl = lib.classifyCrawl(crawlRun(crawlDoc), 60);
  return { generatedAt: 'now', notChecked: [], platforms: [lib.finalizePlatform(slot)] };
}

describe('fleet result carries timing, 429 URLs and what was not fetched', () => {
  it('per platform: timing, the 429 URL list, robots-skipped and sensitive-skipped counts', () => {
    const p = resultFor(doc()).platforms[0];
    assert.equal(p.timing.medianTtfbMs, 120);
    assert.equal(p.timing.p95TtfbMs, 480);
    assert.equal(p.timing.totalCrawlMs, 4200);
    assert.deepEqual(p.timing.breakdownMs, TIMING.breakdownMs);
    assert.deepEqual(p.http429Urls, [{ url: 'https://x.test/api/x', status: 429, retryAfter: '5' }]);
    assert.equal(p.robotsSkipped, 2);
    assert.equal(p.sensitiveSkipped, 4);
  });

  it('the markdown prints a timing line, a "429s:" line and the not-fetched counts', () => {
    const md = renderSummary(resultFor(doc()));
    assert.match(md, /- Timing: 3 page\(s\) in 4\.2s, TTFB median 120ms, p95 480ms, 3 HTTP 429; page fetches 0\.9s/);
    assert.match(md, /- 429s: https:\/\/x\.test\/api\/x \(Retry-After 5\)/);
    assert.match(md, /- Not fetched: 2 page\(s\) \(robots\.txt Disallow\), 4 sensitive auth URL\(s\)/);
  });

  it('control: a crawl with no 429 says "429s: none"; one that printed no timing says NOT REPORTED, not zero', () => {
    const quiet = resultFor(doc({ timing: { ...TIMING, http429: 0, http429Urls: [] } }));
    assert.match(renderSummary(quiet), /- 429s: none/);
    const old = resultFor({ pagesScanned: 3, findings: [], result: 'ALL CLEAR' });
    const p = old.platforms[0];
    assert.equal(p.timing, null);
    assert.equal(p.http429Urls, null);
    assert.equal(p.robotsSkipped, null);
    const md = renderSummary(old);
    assert.match(md, /- Timing: NOT REPORTED/);
    assert.match(md, /- 429s: NOT REPORTED/);
    assert.match(md, /Not fetched: NOT REPORTED page\(s\)/);
  });

  it('a crawl that was never run keeps its platform out of the timing lines', () => {
    const md = renderSummary({ generatedAt: 'now', notChecked: [], platforms: [lib.finalizePlatform(lib.newPlatform({ name: 'y', url: 'https://y.test' }))] });
    assert.doesNotMatch(md, /- Timing:/);
  });

  it('end to end: the real crawl JSON from a local stub flows into the fleet entry', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/robots.txt') { res.writeHead(200); return res.end('User-agent: *\nDisallow: /secret\n'); }
      if (req.url === '/limited') { res.writeHead(429, { 'Retry-After': '0' }); return res.end('slow'); }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      const links = '<a href="/limited">l</a> <a href="/secret">s</a> <a href="/logout">o</a> <a href="/ok">k</a>';
      res.end(`<html><head><title>${req.url}</title><meta name="description" content="d"></head><body>plenty of visible text here so the blank-page check stays quiet, and then some more ${links}</body></html>`);
    });
    servers.push(server);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}`;
    // Async spawn: the stub lives in this process, so the event loop must stay free to answer the crawl.
    const r = await new Promise((resolve) => {
      const child = spawn(process.execPath, [BIN, '--crawl', url, '--crawl-max', '6', '--crawl-page-timeout', '5000', '--json', '--project', makeTempDir('gt-fleet-timing-')],
        { env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });
      let stdout = '';
      child.stdout.on('data', (d) => { stdout += d; });
      const kill = setTimeout(() => child.kill('SIGKILL'), 90000);
      child.on('close', (status) => { clearTimeout(kill); resolve({ status, stdout }); });
    });
    const printed = JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
    const crawl = lib.classifyCrawl({ status: 'ran', exitCode: r.status, doc: printed, durationMs: 1, target: url }, 90);
    assert.ok(crawl.timing && typeof crawl.timing.totalCrawlMs === 'number');
    assert.ok(crawl.http429Urls.some((u) => u.url === `${url}/limited` && u.retryAfter === '0'), JSON.stringify(crawl.http429Urls));
    assert.equal(crawl.robotsSkipped, 1);
    assert.equal(crawl.sensitiveSkipped, 1);
  });
});
