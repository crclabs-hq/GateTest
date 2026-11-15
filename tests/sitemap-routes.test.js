'use strict';

// The sitemap's static section is generated from the page files
// (website/app/lib/seo/static-routes.js). Every public page is either listed
// or named in SITEMAP_EXCLUDE with a reason; robots.txt and the sitemap never
// disagree; the IndexNow list is the same discovery.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { installTsRequire } = require('./helpers/route-harness');

const WEB = path.join(__dirname, '..', 'website');
const APP = path.join(WEB, 'app');
const { SITEMAP_EXCLUDE, discoverStaticRoutes, sitemapStaticRoutes, isExcluded } = require(path.join(APP, 'lib', 'seo', 'static-routes.js'));
const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
const saved = {};

before(() => {
  installTsRequire();
  for (const ext of ['.ts', '.tsx']) {
    saved[ext] = Module._extensions[ext];
    Module._extensions[ext] = (mod, filename) => {
      const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
        fileName: filename,
      });
      mod._compile(outputText, filename);
    };
  }
});
after(() => {
  for (const ext of ['.ts', '.tsx']) {
    if (saved[ext]) Module._extensions[ext] = saved[ext];
    else delete Module._extensions[ext];
  }
});

describe('sitemap static routes come from the page files', () => {
  it('control: discovery finds pages, skips dynamic segments, groups and api', () => {
    const all = discoverStaticRoutes(APP);
    assert.ok(all.includes('/') && all.includes('/pricing') && all.includes('/compare/snyk'));
    assert.ok(all.includes('/admin/overview') || all.includes('/admin'), 'groups are flattened');
    assert.ok(!all.some((r) => r.includes('[') || r.includes('(') || r.startsWith('/api')));
  });

  it('every public page is listed or excluded with a reason', () => {
    const listed = new Set(sitemapStaticRoutes(APP));
    const missing = discoverStaticRoutes(APP).filter((r) => !listed.has(r) && !isExcluded(r));
    assert.deepEqual(missing, []);
    for (const [route, reason] of Object.entries(SITEMAP_EXCLUDE)) {
      assert.ok(typeof reason === 'string' && reason.length > 8, `${route} needs a reason`);
    }
  });

  it('an exclusion names something that exists (no stale entries)', () => {
    const all = discoverStaticRoutes(APP);
    for (const key of Object.keys(SITEMAP_EXCLUDE)) {
      const hit = key.endsWith('/*') ? all.some((r) => r === key.slice(0, -2) || r.startsWith(key.slice(0, -1))) : all.includes(key);
      assert.ok(hit, `SITEMAP_EXCLUDE has ${key} but no such page exists`);
    }
  });

  it('the pages the audit found missing are listed; /dashboard is not', () => {
    const listed = sitemapStaticRoutes(APP);
    for (const r of ['/mcp', '/web', '/wp', '/no-slop', '/playground', '/developers', '/stack', '/noise', '/docs/api']) {
      assert.ok(listed.includes(r), `${r} should be listed`);
    }
    for (const r of ['/dashboard', '/dashboard/usage', '/admin', '/login', '/checkout', '/billing']) {
      assert.ok(!listed.includes(r), `${r} must not be listed`);
    }
  });

  it('robots.txt disallows nothing the sitemap lists', () => {
    const robots = fs.readFileSync(path.join(APP, 'robots.ts'), 'utf8');
    const block = robots.match(/const disallow = \[([\s\S]*?)\]/)[1];
    const disallowed = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]).filter((p) => !p.startsWith('/api'));
    assert.ok(disallowed.length >= 3, 'control: the disallow list was read');
    const listed = sitemapStaticRoutes(APP);
    for (const d of disallowed) {
      assert.ok(!listed.some((r) => r === d || r.startsWith(d + '/')), `${d} is disallowed by robots but listed`);
    }
  });

  it('sitemap() itself emits the discovered pages on the canonical origin, once each', () => {
    const sitemap = require(path.join(APP, 'sitemap.ts')).default;
    const { SITE_URL } = require(path.join(APP, 'lib', 'site-url.js'));
    const urls = sitemap().map((e) => e.url);
    assert.equal(new Set(urls).size, urls.length, 'no duplicates');
    assert.ok(urls.includes(SITE_URL) && urls.includes(`${SITE_URL}/mcp`) && urls.includes(`${SITE_URL}/compare/snyk`));
    assert.ok(!urls.includes(`${SITE_URL}/dashboard`));
    assert.ok(urls.every((u) => u.startsWith(SITE_URL)));
    assert.ok(urls.length > 150, `control: dynamic catalogues expanded (${urls.length})`);
  });

  it('the IndexNow list uses the same discovery', () => {
    const { buildAllUrls } = require(path.join(APP, 'lib', 'seo', 'all-urls.js'));
    const { SITE_URL } = require(path.join(APP, 'lib', 'site-url.js'));
    const urls = buildAllUrls({ appDir: APP });
    assert.ok(urls.includes(`${SITE_URL}/mcp`) && !urls.includes(`${SITE_URL}/dashboard`));
    assert.equal(new Set(urls).size, urls.length);
  });
});
