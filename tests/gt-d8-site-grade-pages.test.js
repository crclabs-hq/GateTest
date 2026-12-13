'use strict';

/** GT-D.8 control-pair tests: dark /site/[domain], POST /api/grade/rescan, GET /api/grade/og, badge-embed flag link. */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { loadTsRoute, ROOT, WEB } = require('./helpers/load-ts-route');
const { resolveSiteGradePage, siteModelFromRow } = require('../website/app/lib/grade-page-site');
const { gradePagesEnabled } = require('../website/app/lib/grade-page');
const badgeEmbed = require('../website/app/lib/badge-embed');
const store = require('../website/app/lib/scan-history-store');
const ledger = require('./helpers/schema-ledger');

const TS = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
const React = require(path.join(WEB, 'node_modules', 'react'));
const ReactDOMServer = require(path.join(WEB, 'node_modules', 'react-dom', 'server'));

class MockNextResponse {
  constructor(body, init = {}) { this.status = init.status || 200; this.body = body; this.headers = new Headers(init.headers || {}); }
  static json(body, init = {}) { return new MockNextResponse(body, init); }
}
const NEXT_SERVER = { NextRequest: class {}, NextResponse: MockNextResponse };
const NOT_FOUND_ERR = new Error('NEXT_NOT_FOUND');

const makeSiteSql = (row, domain = 'example.com') => (strings, ...vals) => {
  const rows = vals[0] === store.hashRepoUrl(`https://${domain}`) && row ? [row] : [];
  return Promise.resolve(strings.join('?').includes("visibility = 'public'") ? rows.filter((r) => r.visibility === 'public') : rows);
};
const makePublicSiteRow = (over = {}) => ({
  repo_hash: store.hashRepoUrl('https://example.com'), tier: 'web', total_issues: 0, total_modules: 2,
  module_summary: [{ name: 'headers', status: 'passed' }, { name: 'tls', status: 'passed' }],
  visibility: 'public', scannedAt: '2026-12-10T12:00:00Z', ...over,
});

function makeSitePageEnv(getDbMock) {
  const file = path.join(WEB, 'app/site/[domain]/page.tsx');
  const { outputText } = TS.transpileModule(fs.readFileSync(file, 'utf8'), { fileName: file, compilerOptions: { module: TS.ModuleKind.CommonJS, target: TS.ScriptTarget.ES2020, jsx: TS.JsxEmit.ReactJSX, esModuleInterop: true } });
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const realReq = m.require.bind(m);
  const mocks = {
    'next/navigation': { notFound: () => { throw NOT_FOUND_ERR; } },
    '@/app/lib/db': { getDb: getDbMock },
    '@/app/lib/seo/schema': { withDefaultOgImage: (meta) => meta },
    './RescanButton': { __esModule: true, default: ({ kind, domain }) => React.createElement('button', { 'data-rescan': `${kind}:${domain}` }, 'Request fresh rescan') },
  };
  m.require = (id) => (Object.prototype.hasOwnProperty.call(mocks, id) ? mocks[id] : id.startsWith('@/') ? realReq(require.resolve(path.join(WEB, id.slice(2)))) : realReq(id));
  m._compile(outputText, file);
  return m.exports;
}
const loadSitePage = makeSitePageEnv;
const makeJsonReq = (body, { ip = '203.0.113.7', origin = 'https://gatetest.io', secFetchSite = 'same-origin' } = {}) =>
  new Request('https://gatetest.io/api/grade/rescan', {
    method: 'POST',
    headers: new Headers({ 'content-type': 'application/json', 'x-forwarded-for': ip, ...(origin ? { origin } : {}), ...(secFetchSite ? { 'sec-fetch-site': secFetchSite } : {}) }),
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const makeGetReq = (qs) => ({ url: `https://gatetest.io/api/grade/og${qs ? `?${qs}` : ''}`, headers: new Headers() });
const withFlag = (val, fn) => {
  const saved = process.env.GATETEST_GRADE_PAGES_ENABLED;
  if (val === undefined) delete process.env.GATETEST_GRADE_PAGES_ENABLED; else process.env.GATETEST_GRADE_PAGES_ENABLED = val;
  return Promise.resolve().then(fn).finally(() => { if (saved === undefined) delete process.env.GATETEST_GRADE_PAGES_ENABLED; else process.env.GATETEST_GRADE_PAGES_ENABLED = saved; });
};

beforeEach(() => ledger.at(store.VISIBILITY_SCHEMA_VERSION));
afterEach(() => ledger.reset());

describe('GT-D.8 /site/[domain] page (dark flag, grade rendering, NOT CHECKED, SSRF/invalid rejection)', () => {
  it('dark flag (unset / "0" / "true"): calls notFound() with ZERO DB calls and sets noindex metadata', async () => {
    for (const flagVal of [undefined, '0', 'true']) {
      await withFlag(flagVal, async () => {
        let dbCalls = 0;
        const page = loadSitePage(() => { dbCalls += 1; return makeSiteSql(makePublicSiteRow()); });
        await assert.rejects(() => page.default({ params: Promise.resolve({ domain: 'example.com' }) }), (e) => e === NOT_FOUND_ERR);
        assert.deepEqual((await page.generateMetadata({ params: Promise.resolve({ domain: 'example.com' }) })).robots, { index: false, follow: false });
        assert.equal(dbCalls, 0);
      });
    }
  });

  it('flag on: valid public /site/example.com renders A grade, score, timestamp, count breakdown, RescanButton, and OG metadata', async () => {
    await withFlag('1', async () => {
      const page = loadSitePage(() => makeSiteSql(makePublicSiteRow()));
      const html = ReactDOMServer.renderToStaticMarkup(await page.default({ params: Promise.resolve({ domain: 'Example.COM' }) }));
      for (const re of [/example\.com/, /Grade A/, /100\/100/, /Scanned 2026-12-10/, /2 of 2 modules produced a result/, /Request fresh rescan/]) assert.match(html, re);
      assert.doesNotMatch(html, /<strong>NOT CHECKED:<\/strong>/);
      const meta = await page.generateMetadata({ params: Promise.resolve({ domain: 'example.com' }) });
      assert.match(String(meta.title), /example\.com: grade A/);
      assert.match(meta.openGraph.images[0].url, /\/api\/grade\/og\?kind=site&domain=example\.com/);
    });
  });

  it('flag on: incomplete / unparsed site scan renders honest NOT CHECKED banner and withholds passing grade', async () => {
    await withFlag('1', async () => {
      const row = makePublicSiteRow({ unparsedFiles: 3, module_summary: [{ name: 'headers', status: 'passed' }, { name: 'tls', status: 'skipped' }] });
      const html = ReactDOMServer.renderToStaticMarkup(await loadSitePage(() => makeSiteSql(row)).default({ params: Promise.resolve({ domain: 'example.com' }) }));
      for (const re of [/<strong>NOT CHECKED:<\/strong>/, /Grade not checked/, /3 file\(s\) could not be parsed/]) assert.match(html, re);
    });
  });

  it('flag on: private/loopback/SSRF/invalid domains and hidden rows fail closed with notFound()', async () => {
    await withFlag('1', async () => {
      let dbCalls = 0;
      const page = loadSitePage(() => { dbCalls += 1; return makeSiteSql(makePublicSiteRow()); });
      for (const bad of ['127.0.0.1', '169.254.169.254', '10.0.0.1', '::1', 'localhost', 'metadata.google.internal', 'printer.local', '../etc', 'example.com:8080']) {
        await assert.rejects(() => page.default({ params: Promise.resolve({ domain: bad }) }), (e) => e === NOT_FOUND_ERR, bad);
      }
      assert.equal(dbCalls, 0);
      for (const hidden of [makePublicSiteRow({ visibility: 'private' }), makePublicSiteRow({ explicitly_requested: false }), makePublicSiteRow({ opted_out: true })]) {
        const res = await resolveSiteGradePage({ domain: 'example.com', env: { GATETEST_GRADE_PAGES_ENABLED: '1' }, getSql: () => makeSiteSql(hidden), isEnabled: gradePagesEnabled });
        assert.deepEqual(res, { kind: 'not_found' });
      }
    });
  });
});

describe('GT-D.8 POST /api/grade/rescan (dark flag, CSRF, IP/target rate limits, SSRF, fixed trust: untrusted)', () => {
  function loadRescan({ csrf = true, ipAllowed = true, cooldownMap = new Map(), enqueued = [] } = {}) {
    return loadTsRoute('app/api/grade/rescan/route.ts', {
      'next/server': NEXT_SERVER,
      '@/app/lib/db': { getDb: () => () => Promise.resolve([]) },
      '@/app/lib/password-auth-http': { csrfOk: () => csrf },
      '@/app/lib/db-rate-limit': {
        dbLimiter: ({ namespace }) => (namespace === 'grade-rescan-ip'
          ? { guard: async () => (ipAllowed ? { allowed: true } : { allowed: false, status: 429, headers: { 'Retry-After': '60' } }) }
          : { limiter: { check: async (k) => { const n = (cooldownMap.get(k) || 0) + 1; cooldownMap.set(k, n); return { allowed: n <= 1, resetMs: 900_000 }; } } }),
      },
      '@/app/lib/scan-queue-store': { enqueueScan: async (opts) => { enqueued.push(opts); return { duplicate: false, id: enqueued.length }; } },
    });
  }

  it('dark flag: returns 404 with private, no-store and performs zero enqueues', async () => {
    for (const flagVal of [undefined, '0']) {
      await withFlag(flagVal, async () => {
        const enqueued = [];
        const res = await loadRescan({ enqueued }).POST(makeJsonReq({ kind: 'site', domain: 'example.com' }));
        assert.equal(res.status, 404);
        assert.equal(res.headers.get('cache-control'), 'private, no-store');
        assert.equal(enqueued.length, 0);
      });
    }
  });

  it('flag on: rejects cross-origin (403), IP rate limit (429), and invalid/private/SSRF targets (400)', async () => {
    await withFlag('1', async () => {
      const enqueued = [];
      const r403 = await loadRescan({ csrf: false, enqueued }).POST(makeJsonReq({ kind: 'site', domain: 'example.com' }));
      assert.equal(r403.status, 403);
      assert.equal(r403.headers.get('cache-control'), 'private, no-store');
      const r429 = await loadRescan({ ipAllowed: false, enqueued }).POST(makeJsonReq({ kind: 'site', domain: 'example.com' }));
      assert.equal(r429.status, 429);
      assert.equal(r429.headers.get('cache-control'), 'private, no-store');

      const { POST } = loadRescan({ enqueued });
      for (const payload of [
        { kind: 'site', domain: '127.0.0.1' }, { kind: 'site', domain: '169.254.169.254' }, { kind: 'site', domain: '10.0.0.5' },
        { kind: 'site', domain: '::1' }, { kind: 'site', domain: 'localhost' }, { kind: 'site', domain: 'metadata.google.internal' },
        { kind: 'site', domain: 'printer.local' }, { kind: 'site', domain: '../etc/passwd' }, { kind: 'repo', owner: 'acme', repo: '../secret' },
        { kind: 'repo', owner: 'acme', repo: 'a..b' }, { kind: 'repo', owner: '<script>', repo: 'widget' }, { kind: 'other', domain: 'example.com' },
      ]) {
        const res = await POST(makeJsonReq(payload));
        assert.equal(res.status, 400, JSON.stringify(payload));
        assert.equal(res.headers.get('cache-control'), 'private, no-store');
      }
      assert.equal(enqueued.length, 0);
    });
  });

  it('flag on: enforces trust:"untrusted" (ignoring trust:"trusted") and 15-minute per-target cooldown', async () => {
    await withFlag('1', async () => {
      const enqueued = [];
      const { POST } = loadRescan({ enqueued });
      const siteRes = await POST(makeJsonReq({ kind: 'site', domain: 'Example.COM', trust: 'trusted' }));
      assert.deepEqual([siteRes.status, siteRes.headers.get('cache-control'), siteRes.body.trust, enqueued[0].metadata.trust, enqueued[0].metadata.url], [202, 'private, no-store', 'untrusted', 'untrusted', 'https://example.com']);
      assert.match(enqueued[0].triggeredBy, /^grade-rescan:[0-9a-f]{16}$/);

      const dup = await POST(makeJsonReq({ kind: 'site', domain: 'example.com' }));
      assert.deepEqual([dup.status, dup.body.code, dup.headers.get('cache-control')], [429, 'target_cooldown', 'private, no-store']);
      assert.ok(Number(dup.headers.get('retry-after')) > 0);

      const repoRes = await POST(makeJsonReq({ kind: 'repo', owner: 'acme', repo: 'widget', trust: 'trusted' }));
      assert.deepEqual([repoRes.status, repoRes.body.trust, enqueued[1].repository, enqueued[1].metadata.trust, enqueued[1].metadata.url], [202, 'untrusted', 'acme/widget', 'untrusted', 'https://github.com/acme/widget']);
      const mixedCaseDup = await POST(makeJsonReq({ kind: 'repo', owner: 'Acme', repo: 'Widget' }));
      assert.deepEqual([mixedCaseDup.status, mixedCaseDup.body.code, mixedCaseDup.headers.get('cache-control')], [429, 'target_cooldown', 'private, no-store']);
    });
  });
});

describe('GT-D.8 GET /api/grade/og (dark flag, SVG card, NOT CHECKED, XML escaping, Cache-Control)', () => {
  function loadOg({ repoResult, siteResult } = {}) {
    return loadTsRoute('app/api/grade/og/route.ts', {
      'next/server': NEXT_SERVER,
      '@/app/lib/db': { getDb: () => () => Promise.resolve([]) },
      '@/app/lib/badge-svg': { escapeXml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;') },
      '@/app/lib/grade-page': { gradePagesEnabled, resolveGradePage: async () => repoResult || { kind: 'not_found' } },
      '@/app/lib/grade-page-site': {
        ALLOWED_KINDS: { REPO: 'repo', SITE: 'site' },
        parsePublicGradeRoute: require('../src/core/public-grade-page-guard').parsePublicGradeRoute,
        resolveSiteGradePage: async () => siteResult || { kind: 'not_found' },
      },
    });
  }

  it('dark flag returns 404 + no-store; flag on renders deterministic SVG (public cache + sandbox CSP), real hex colors, and NOT CHECKED', async () => {
    const fullModel = siteModelFromRow('example.com', makePublicSiteRow());
    const partialModel = siteModelFromRow('example.com', makePublicSiteRow({ module_summary: [{ name: 'headers', status: 'passed' }, { name: 'tls', status: 'skipped' }] }));
    const siteResult = { kind: 'page', model: fullModel, guard: { eligible: true, canShowPassingGrade: true } };
    const repoResult = { kind: 'page', model: { repository: 'acme/widget', grade: null, gradeColor: null, score: null, scannedAt: '2026-12-10T00:00:00Z', modulesChecked: 1, modulesTotal: 3 }, guard: { eligible: true, canShowPassingGrade: false } };
    for (const off of [undefined, '0']) {
      await withFlag(off, async () => {
        const res = await loadOg({ siteResult }).GET(makeGetReq('kind=site&domain=example.com'));
        assert.deepEqual([res.status, /no-store/.test(res.headers.get('cache-control'))], [404, true]);
      });
    }
    await withFlag('1', async () => {
      const { GET } = loadOg({ siteResult, repoResult });
      const ok1 = await GET(makeGetReq('kind=site&domain=example.com'));
      const ok2 = await GET(makeGetReq('kind=site&domain=example.com'));
      assert.deepEqual([ok1.status, ok1.headers.get('content-type'), ok1.headers.get('cache-control'), ok1.headers.get('content-security-policy'), ok1.body === ok2.body], [200, 'image/svg+xml; charset=utf-8', 'public, max-age=300', "default-src 'none'; sandbox", true]);
      assert.match(ok1.body, /example\.com/);
      assert.match(ok1.body, />A</);
      assert.match(ok1.body, /stroke="#22c55e"/);
      const amber = await loadOg({ siteResult: { kind: 'page', model: partialModel, guard: { eligible: true, canShowPassingGrade: true } } }).GET(makeGetReq('kind=site&domain=example.com'));
      assert.match(amber.body, /stroke="#f59e0b"/);
      const unverified = await GET(makeGetReq('kind=repo&owner=acme&repo=widget'));
      assert.equal(unverified.status, 200);
      assert.match(unverified.body, /NOT CHECKED/);
      assert.doesNotMatch(unverified.body, />A</);
    });
  });

  it('flag on: rejects <script>/SSRF params with 404 + no-store and XML-escapes unsafe model strings', async () => {
    await withFlag('1', async () => {
      const { GET } = loadOg({
        repoResult: { kind: 'page', model: { repository: 'acme/<script>alert(1)</script>', grade: 'B', gradeColor: '"><script>', score: 82, scannedAt: '2026-12-10T00:00:00Z', modulesChecked: 2, modulesTotal: 2 }, guard: { eligible: true, canShowPassingGrade: true } },
      });
      for (const qs of ['kind=site&domain=<script>alert(1)</script>.com', 'kind=repo&owner=<script>&repo=widget', 'kind=site&domain=127.0.0.1', 'kind=site&domain=localhost']) {
        const miss = await GET(makeGetReq(qs));
        assert.equal(miss.status, 404, qs);
        assert.match(miss.headers.get('cache-control'), /no-store/);
      }
      const escaped = await GET(makeGetReq('kind=repo&owner=acme&repo=widget'));
      assert.equal(escaped.status, 200);
      assert.ok(!escaped.body.includes('<script>'));
      assert.ok(escaped.body.includes('&lt;script&gt;'));
      assert.ok(escaped.body.includes('stroke="dimgray"'));
    });
  });
});

describe('GT-D.8 badge-embed.js flag-gated link target & static hygiene', () => {
  it('flag off keeps /score/<owner>/<repo>; flag on links to /r/<owner>/<repo>', async () => {
    await withFlag(undefined, () => {
      assert.equal(badgeEmbed.isGradePagesEnabled(), false);
      for (const s of [badgeEmbed.badgeLinkTarget('acme/widget'), badgeEmbed.badgeMarkdown('acme/widget'), badgeEmbed.badgeHtml('acme/widget'), badgeEmbed.badgeRst('acme/widget')]) {
        assert.match(s, /\/score\/acme\/widget\?ref=badge/);
      }
    });
    await withFlag('1', () => {
      assert.equal(badgeEmbed.isGradePagesEnabled(), true);
      for (const s of [badgeEmbed.badgeLinkTarget('acme/widget'), badgeEmbed.badgeMarkdown('acme/widget'), badgeEmbed.badgeHtml('acme/widget'), badgeEmbed.badgeRst('acme/widget')]) {
        assert.match(s, /\/r\/acme\/widget\?ref=badge/);
      }
    });
    assert.match(badgeEmbed.badgeLinkTarget('acme/widget', { GATETEST_GRADE_PAGES_ENABLED: '1' }), /\/r\/acme\/widget\?ref=badge$/);
    assert.match(badgeEmbed.badgeLinkTarget('acme/widget', { GATETEST_GRADE_PAGES_ENABLED: '0' }), /\/score\/acme\/widget\?ref=badge$/);
  });

  it('new website files contain no dangerouslySetInnerHTML, AI vendors, GateTest Limited, or open-source claims', () => {
    for (const rel of ['website/app/site/[domain]/page.tsx', 'website/app/site/[domain]/RescanButton.tsx', 'website/app/api/grade/rescan/route.ts', 'website/app/api/grade/og/route.ts', 'website/app/lib/badge-embed.js']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.doesNotMatch(src, /dangerouslySetInnerHTML/, rel);
      assert.doesNotMatch(src, /claude|anthropic|openai/i, rel);
      assert.doesNotMatch(src, /GateTest Limited/i, rel);
      assert.doesNotMatch(src, /\bopen[- ]source\b/i, rel);
    }
  });
});
