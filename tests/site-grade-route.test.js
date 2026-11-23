'use strict';

/**
 * GT-D.9 — the website grade on the URL-scan API (POST /api/web/scan and the
 * stream the /web page reads), end to end with no external network.
 *
 * Both REAL route handlers run with the real fetchLivePage (global fetch is a
 * local fake that answers like a site), the real webHeaders / cookieSecurity /
 * accessibility modules (a stand-in engine runs them on the fetched page), the
 * real rubric, and a stubbed TLS probe. Pairs:
 *   - a hardened page -> A, a bare page -> lower, with the same shape;
 *   - TLS answered -> graded, TLS unreachable -> grade null with the reason;
 *   - page fetch dead -> 200, grade null, nothing claimed;
 *   - the JSON route and the stream agree on the same inputs (one definition);
 *   - the grade rides in `reportUrl`, the one share link.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsRoute, ROOT } = require('./helpers/load-ts-route');
const { makeTempDir } = require('./helpers/tmp-dir');
process.env.GATETEST_SHARE_SIGNING_KEY = process.env.GATETEST_SHARE_SIGNING_KEY || 'test-share-key';
const share = require('../website/app/lib/web-scan-share');

const SUITE = ['webHeaders', 'cookieSecurity', 'accessibility'];
const HARDENED = {
  'content-security-policy': "default-src 'self'; script-src 'self'; frame-ancestors 'none'",
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'content-type': 'text/html; charset=utf-8',
  'content-encoding': 'br',
};
const BARE = { 'content-type': 'text/html; charset=utf-8' };
const BODY = '<p>Paragraph of real content for the page.</p>'.repeat(8);
const PAGE_OK = `<!doctype html><html lang="en"><head><title>Site</title></head><body><header><nav><a href="/">Home</a></nav></header><main><h1>Welcome</h1>${BODY}<img src="/a.png" alt="A"></main><footer>f</footer></body></html>`;
const TLS_OK = { status: 'ok', protocol: 'TLSv1.3', authorized: true, authorizationError: null, daysToExpiry: 60 };

let engineFile;
const state = { tls: TLS_OK, probedWith: [] };

function fakeFetch(headers, html, status = 200) {
  return async (url) => ({
    url: String(url), status, headers: new Headers(headers), text: async () => html,
  });
}

before(() => {
  engineFile = path.join(makeTempDir('gt-sitegrade-engine-'), 'engine.js');
  fs.writeFileSync(engineFile, [
    `const Mods = { webHeaders: require(${JSON.stringify(path.join(ROOT, 'src/modules/web-headers'))}),`,
    `  cookieSecurity: require(${JSON.stringify(path.join(ROOT, 'src/modules/cookie-security'))}),`,
    `  accessibility: require(${JSON.stringify(path.join(ROOT, 'src/modules/accessibility'))}) };`,
    `const SUITE = ${JSON.stringify(SUITE)};`,
    'class GateTest {',
    '  constructor(root, opts) { this.opts = opts; this.config = { set(k, v) { this[k] = v; }, data: {}, getSuite: () => SUITE }; }',
    '  init() { return this; }',
    '  async runSuite() {',
    '    const results = [];',
    '    for (const name of SUITE) {',
    '      const r = { module: name, checks: [], addCheck(n, passed, d = {}) { this.checks.push({ name: n, passed, ...d }); }, toJSON() { return { module: name, checks: this.checks }; } };',
    '      await new Mods[name]().run(r, this.config);',
    '      if (this.opts.onProgress) this.opts.onProgress("module:end", r);',
    '      results.push(r.toJSON());',
    '    }',
    '    return { results, gateStatus: "PASSED" };',
    '  }',
    '}',
    'module.exports = { GateTest };',
    '',
  ].join('\n'));
});
after(() => { /* makeTempDir removes engine dir at exit */ });

const jsonMocks = () => ({
  'next/server': { NextResponse: { json: (body, init) => ({ status: (init && init.status) || 200, body }) } },
  '@/app/lib/full-report-auth': { resolveFullReportAccess: async () => false, checkFullReportAccessState: async () => ({ access: 'denied', reason: 'no_session' }) },
  '@/app/lib/ssrf-guard': { resolveAndValidateUrl: async (u) => ({ ok: true, url: new URL(/^https?:/.test(u) ? u : `https://${u}`) }) },
  '@/app/lib/engine-build': { engineBuild: () => 'test-build' },
  '@/app/lib/engine-entry-resolver.js': { resolveEngineEntry: () => engineFile },
  '@/app/lib/reliability/url-prober': { probeUrl: async () => ({ findings: [], durationMs: 1, status: 200 }) },
  '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
  // The real fetchLivePage, with the address validation (src/core/guarded-fetch.js) opted out: the
  // fake site is `site.example`, a reserved name no resolver answers and no hosted scan may fetch.
  // tests/ssrf-redirect-guard.test.js proves the validation itself.
  '@/app/lib/live-scan-config': (() => {
    const real = require('../website/app/lib/live-scan-config');
    return { ...real, fetchLivePage: (u, o) => real.fetchLivePage(u, { ...o, allowPrivateNetwork: true }) };
  })(),
  // The routes fetch the page through the shared deadline helper (website/app/lib/live-scan-deadline.js); same opt-out.
  '@/app/lib/live-scan-deadline': (() => {
    const real = require('../website/app/lib/live-scan-deadline');
    return { fetchLivePageUnderDeadline: (u, o) => real.fetchLivePageUnderDeadline(u, { ...o, fetchOpts: { allowPrivateNetwork: true } }) };
  })(),
  '@/app/lib/site-grade-probe': { probeTls: async (url, opts) => { state.probedWith.push({ url, opts }); return state.tls; } },
});
const streamMocks = () => ({
  ...jsonMocks(),
  '@/app/lib/web-runtime-gate': { gateRuntimeScan: async () => ({ status: 'unavailable', reason: 'not-configured' }) },
});

const req = (url) => ({
  headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) },
  json: async () => ({ url }),
});

async function withFetch(impl, fn) {
  const real = global.fetch;
  global.fetch = impl;
  try { return await fn(); } finally { global.fetch = real; }
}

async function scanJson(url, impl) {
  return withFetch(impl, async () => {
    const POST = loadTsRoute('app/api/web/scan/route.ts', jsonMocks()).POST;
    const t0 = Date.now();
    const res = await POST(req(url));
    return { res, ms: Date.now() - t0 };
  });
}

async function scanStream(url, impl) {
  return withFetch(impl, async () => {
    const POST = loadTsRoute('app/api/web/scan/stream/route.ts', streamMocks()).POST;
    const res = await POST(req(url));
    const text = await res.text();
    const block = text.split('\n\n').find((b) => b.startsWith('event: complete\n'));
    assert.ok(block, `the stream sent no complete event:\n${text.slice(0, 500)}`);
    return JSON.parse(block.slice(block.indexOf('data: ') + 'data: '.length));
  });
}

describe('POST /api/web/scan carries siteGrade (GT-D.9)', () => {
  it('a hardened page: an A, four categories checked, all clean, in under a minute', async () => {
    state.tls = TLS_OK;
    const { res, ms } = await scanJson('https://site.example', fakeFetch(HARDENED, PAGE_OK));
    assert.equal(res.status, 200);
    const g = res.body.siteGrade;
    assert.equal(g.grade, 'A', g.summary);
    assert.equal(g.checkedCount, 4);
    assert.deepEqual(g.notChecked, []);
    for (const c of ['headers', 'tls', 'a11y', 'perf']) assert.equal(g.categories[c].score, 100, `${c}: ${JSON.stringify(g.categories[c])}`);
    // 60 s is the hosted route's own deadline (6x the 10 s line a busy runner can reach); it only
    // separates "answered" from "hung".
    assert.ok(ms < 60_000, `${ms} ms`);
    assert.equal(g.categories.perf.measured.contentEncoding, 'br', 'performance was measured from the fetched response');
  });

  it('control: a bare page (no HSTS, CSP, framing protection) grades lower on the same pipeline', async () => {
    state.tls = TLS_OK;
    const { res } = await scanJson('https://site.example', fakeFetch(BARE, PAGE_OK));
    const g = res.body.siteGrade;
    assert.notEqual(g.grade, 'A');
    assert.ok(g.categories.headers.score <= 55, `${g.categories.headers.score}`);
    const ids = g.categories.headers.deductions.map((d) => d.id);
    assert.ok(ids.includes('web-headers:live-missing-hsts') && ids.includes('web-headers:live-missing-csp'), ids.join());
    assert.deepEqual(Object.keys(g).sort(), Object.keys((await scanJson('https://site.example', fakeFetch(HARDENED, PAGE_OK))).res.body.siteGrade).sort(), 'same shape either way');
  });

  it('the TLS probe is asked about the scanned origin, and TLS unreachable withholds the grade with its reason', async () => {
    state.probedWith.length = 0;
    state.tls = { status: 'unreachable', reason: 'the TLS handshake did not complete (ECONNRESET)' };
    const { res } = await scanJson('https://site.example/some/path', fakeFetch(HARDENED, PAGE_OK));
    const g = res.body.siteGrade;
    assert.equal(state.probedWith[0].url, 'https://site.example');
    assert.equal(g.grade, null);
    assert.deepEqual(g.notChecked, [{ category: 'tls', reason: 'the TLS handshake did not complete (ECONNRESET)' }]);
    assert.match(g.summary, /^Not graded: 3 of 4 categories checked/);
    assert.equal(res.body.healthScore.grade.length, 1, 'the Health Score is unaffected by the withheld grade');
  });

  it('a page that cannot be fetched is still a 200, with no grade and no claim', async () => {
    state.tls = TLS_OK;
    const { res } = await scanJson('https://site.example', async () => { throw new Error('network down'); });
    assert.equal(res.status, 200);
    const g = res.body.siteGrade;
    assert.equal(g.grade, null);
    assert.equal(g.checkedCount, 1, 'only the handshake answered');
    assert.match(g.categories.headers.reason, /could not be fetched|did not run|not a live URL/);
  });

  it('the share link is the existing reportUrl and it restores the grade', async () => {
    state.tls = TLS_OK;
    const { res } = await scanJson('https://site.example', fakeFetch(HARDENED, PAGE_OK));
    const restored = share.decodeShareData(res.body.reportUrl.split('?s=')[1].split('&')[0]);
    assert.ok(restored);
    assert.equal(restored.siteGrade.grade, res.body.siteGrade.grade);
    assert.deepEqual(restored.siteGrade.categories.headers, res.body.siteGrade.categories.headers);
  });
});

describe('the stream route and the JSON route give one grade (Doctrine #4)', () => {
  for (const [label, headers, tls] of [
    ['hardened', HARDENED, TLS_OK],
    ['bare', BARE, TLS_OK],
    ['legacy protocol', HARDENED, { ...TLS_OK, protocol: 'TLSv1.1' }],
    ['tls unreachable', HARDENED, { status: 'unreachable', reason: 'no TLS handshake within 6 s' }],
  ]) {
    it(`${label}: identical siteGrade from both routes`, async () => {
      state.tls = tls;
      const json = (await scanJson('https://site.example', fakeFetch(headers, PAGE_OK))).res.body.siteGrade;
      const stream = (await scanStream('https://site.example', fakeFetch(headers, PAGE_OK))).siteGrade;
      assert.ok(stream, 'the complete event carries siteGrade');
      // The performance sample is a real clock reading per request; everything else must match.
      const strip = (g) => ({ ...g, categories: { ...g.categories, perf: { ...g.categories.perf, measured: undefined } } });
      assert.deepEqual(strip(stream), strip(json));
    });
  }

  it('source contract: both routes import the one rubric and the one probe, and compute no letter themselves', () => {
    for (const rel of ['website/app/api/web/scan/route.ts', 'website/app/api/web/scan/stream/route.ts']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\("@\/app\/lib\/site-grade"\)/, rel);
      assert.match(src, /require\("@\/app\/lib\/site-grade-probe"\)/, rel);
      assert.match(src, /\bsiteGrade\b/, rel);
      assert.doesNotMatch(src, /scoreToGrade/, `${rel} must not grade itself`);
    }
    const ui = fs.readFileSync(path.join(ROOT, 'website/app/components/UrlScanFlow.tsx'), 'utf8');
    assert.match(ui, /result\.siteGrade && \(\s*<SiteGradeCard/, 'the card renders only when the result carries a grade');
  });
});
