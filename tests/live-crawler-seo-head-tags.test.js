// Crawler SEO checks (2026-10-04 re-crawl of gluecron.com):
// - /api/graphql, a GraphQL explorer that answers HTML, was the only page
//   reported missing a description and canonical. An API endpoint is not an
//   indexed page; the shared isApiEndpointPath definition now applies here.
// - The head-tag regexes required `name` before `content` and `rel` before
//   `href`; the opposite (equally valid) order read as missing.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { hasHeadTag } = require('../src/modules/live-crawler-http-engine');

describe('crawler: head tags in any attribute order', () => {
  it('finds a description and a canonical whatever the attribute order', () => {
    assert.ok(hasHeadTag('<meta content="Repos" name="description">', 'meta', { name: 'description' }, 'content'));
    assert.ok(hasHeadTag('<meta name="description" content="Repos">', 'meta', { name: 'description' }, 'content'));
    assert.ok(hasHeadTag('<link href="https://x.test/a" rel="canonical"/>', 'link', { rel: 'canonical' }, 'href'));
    assert.ok(hasHeadTag("<link rel='canonical' href='https://x.test/a'>", 'link', { rel: 'canonical' }, 'href'));
  });
  it('control: an empty description, a different meta, or a non-canonical link is missing', () => {
    assert.ok(!hasHeadTag('<meta name="description" content="  ">', 'meta', { name: 'description' }, 'content'));
    assert.ok(!hasHeadTag('<meta name="viewport" content="width=device-width">', 'meta', { name: 'description' }, 'content'));
    assert.ok(!hasHeadTag('<link rel="stylesheet" href="/a.css">', 'link', { rel: 'canonical' }, 'href'));
  });
});

describe('crawler: API endpoints are not SEO pages', () => {
  const http = require('node:http');
  const path = require('node:path');
  const { execFile } = require('node:child_process');

  it('an HTML GraphQL explorer under /api is not reported; a content page missing both still is', async () => {
    const head = (extra) => `<html lang="en"><head><title>T ${extra}</title>${extra}</head><body><main><h1>Hello world page</h1><p>${'Some readable content. '.repeat(10)}</p><a href="/about">About</a> <a href="/api/graphql">GraphQL</a></main></body></html>`;
    const server = http.createServer((req, res) => {
      const pages = {
        '/': head('<meta content="Home" name="description"><link href="http://127.0.0.1/" rel="canonical">'),
        '/about': head(''),
        '/api/graphql': head('<!-- GraphiQL -->'),
      };
      if (!pages[req.url]) { res.writeHead(404); return res.end('nope'); }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(pages[req.url]);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const out = await new Promise((resolve) => {
        execFile(process.execPath, [path.join(__dirname, '..', 'bin', 'gatetest.js'), '--crawl', base, '--format', 'json'],
          { env: { ...process.env, GATETEST_NO_TELEMETRY: '1' }, timeout: 120000, maxBuffer: 1 << 24 },
          (err, stdout) => resolve(stdout));
      });
      const report = JSON.parse(out);
      const pagesOf = (type) => {
        const f = report.findings.find((x) => x.type === type);
        return f ? (Array.isArray(f.pages) ? f.pages : [f.url]) : [];
      };
      for (const type of ['missing-canonical', 'missing-meta-description']) {
        const pages = pagesOf(type);
        assert.ok(pages.some((p) => p.endsWith('/about')), `${type} still reports /about: ${JSON.stringify(pages)}`);
        assert.ok(!pages.some((p) => p.includes('/api/graphql')), `${type} skips /api/graphql: ${JSON.stringify(pages)}`);
        assert.ok(!pages.some((p) => p === `${base}/` || p === base), `${type} reads the reversed-order tags on /: ${JSON.stringify(pages)}`);
      }
    } finally { server.close(); }
  });
});
