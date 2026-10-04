// External link checks (2026-10-04 live walk of gatetest.io):
// - marketplace.visualstudio.com/items answers HEAD 404 and GET 200 — the
//   crawler only sent HEAD, so a live extension page read as a broken link.
//   A link is broken only if a GET fails too.
// - claude.ai, npmjs.com and vultr.com answer a scanner with a Cloudflare
//   bot challenge (403 + cf-mitigated: challenge). That is "not checked",
//   never "broken".
// Run against a real local server; a real 404 and a plain 403 still fail.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const helpers = require('../src/modules/live-crawler-http-helpers');

let server;
let base;
const methods = new Map();

before(async () => {
  server = http.createServer((req, res) => {
    methods.set(req.url, [...(methods.get(req.url) || []), req.method]);
    if (req.url === '/head-404') {
      if (req.method === 'HEAD') { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<html><body>extension page</body></html>');
    }
    if (req.url === '/challenge') { res.writeHead(403, { 'cf-mitigated': 'challenge', server: 'cloudflare' }); return res.end('Just a moment...'); }
    if (req.url === '/forbidden') { res.writeHead(403, { server: 'nginx' }); return res.end('forbidden'); }
    if (req.url === '/gone') { res.writeHead(404); return res.end('nope'); }
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); helpers._hostDelayMs.clear(); });

describe('live crawler — external link checks', () => {
  it('a page that answers HEAD 404 but GET 200 is not broken', async () => {
    const r = await helpers.checkUrl(`${base}/head-404`, 5000);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(methods.get('/head-404'), ['HEAD', 'GET']);
  });
  it('a 2xx HEAD is not re-requested with GET', async () => {
    await helpers.checkUrl(`${base}/fine`, 5000);
    assert.deepStrictEqual(methods.get('/fine'), ['HEAD']);
  });
  it('a Cloudflare bot challenge is "not checked", never broken', async () => {
    const r = await helpers.checkUrl(`${base}/challenge`, 5000);
    assert.strictEqual(r.rateLimited, true);
    assert.strictEqual(r.reason, 'bot-challenge');
  });
  it('control: a 404 on both HEAD and GET is still broken', async () => {
    const r = await helpers.checkUrl(`${base}/gone`, 5000);
    assert.strictEqual(r.status, 404);
    assert.ok(!r.rateLimited);
  });
  it('control: a plain 403 from an origin server is still a failure', async () => {
    const r = await helpers.checkUrl(`${base}/forbidden`, 5000);
    assert.strictEqual(r.status, 403);
    assert.ok(!r.rateLimited);
  });
  it('isBotChallenge reads the edge headers, not the status alone', () => {
    assert.ok(helpers.isBotChallenge({ status: 403, headers: { 'cf-mitigated': 'challenge' } }));
    assert.ok(helpers.isBotChallenge({ status: 403, headers: { server: 'AkamaiGHost' } }));
    assert.ok(!helpers.isBotChallenge({ status: 403, headers: { server: 'nginx' } }));
    assert.ok(!helpers.isBotChallenge({ status: 404, headers: { 'cf-mitigated': 'challenge' } }));
  });
});
