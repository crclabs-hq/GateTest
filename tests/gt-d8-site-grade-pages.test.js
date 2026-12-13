'use strict';

/** GT-D.8 control-pair tests: resolveSiteGradePage, POST /api/grade/rescan, GET /api/grade/og, badge-embed, and real runWorkerTick -> isPublicRepo -> resolveGradePage integration. */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsRoute, ROOT } = require('./helpers/load-ts-route');
const { resolveSiteGradePage, siteModelFromRow } = require('../website/app/lib/grade-page-site');
const { gradePagesEnabled, resolveGradePage, modelFromRow } = require('../website/app/lib/grade-page');
const { runWorkerTick } = require('../website/app/lib/scan-worker');
const { scopedTrust } = require('../src/core/trust-context');
const badgeEmbed = require('../website/app/lib/badge-embed');
const store = require('../website/app/lib/scan-history-store');
const ledger = require('./helpers/schema-ledger');

class MockNextResponse {
  constructor(body, init = {}) { this.status = init.status || 200; this.body = body; this.headers = new Headers(init.headers || {}); }
  static json(body, init = {}) { return new MockNextResponse(body, init); }
}
const NEXT_SERVER = { NextRequest: class {}, NextResponse: MockNextResponse };

const makeSiteSql = (row, domain = 'example.com') => (strings, ...vals) => {
  const rows = vals[0] === store.hashRepoUrl(`https://${domain}`) && row ? [row] : [];
  return Promise.resolve(strings.join('?').includes("visibility = 'public'") ? rows.filter((r) => r.visibility === 'public') : rows);
};
const makePublicSiteRow = (over = {}) => ({
  repo_hash: store.hashRepoUrl('https://example.com'), tier: 'web', total_issues: 0, total_modules: 2,
  module_summary: [{ name: 'headers', status: 'passed' }, { name: 'tls', status: 'passed' }],
  visibility: 'public', scannedAt: '2026-12-10T12:00:00Z', ...over,
});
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

describe('GT-D.8 resolveSiteGradePage (dark flag, grade resolution, NOT CHECKED, SSRF/invalid rejection)', () => {
  it('dark flag (unset / "0" / "true"): returns not_found with ZERO DB calls', async () => {
    for (const flagVal of [undefined, '0', 'true']) {
      let dbCalls = 0;
      const env = flagVal === undefined ? {} : { GATETEST_GRADE_PAGES_ENABLED: flagVal };
      const res = await resolveSiteGradePage({ domain: 'example.com', env, getSql: () => { dbCalls += 1; return makeSiteSql(makePublicSiteRow()); }, isEnabled: gradePagesEnabled });
      assert.deepEqual([res, dbCalls], [{ kind: 'not_found' }, 0]);
    }
  });

  it('flag on: valid public example.com resolves A grade + hex color; unparsed files yield NOT CHECKED; bad/hidden fail closed', async () => {
    const ok = await resolveSiteGradePage({ domain: 'Example.COM', env: { GATETEST_GRADE_PAGES_ENABLED: '1' }, getSql: () => makeSiteSql(makePublicSiteRow()), isEnabled: gradePagesEnabled });
    assert.deepEqual([ok.kind, ok.model.domain, ok.model.grade, ok.model.gradeColor, ok.model.score, ok.guard.canonicalPath, ok.headers['X-Robots-Tag']], ['page', 'example.com', 'A', '#22c55e', 100, '/site/example.com', 'index, follow']);

    const unparsed = await resolveSiteGradePage({ domain: 'example.com', env: { GATETEST_GRADE_PAGES_ENABLED: '1' }, getSql: () => makeSiteSql(makePublicSiteRow({ unparsedFiles: 3 })), isEnabled: gradePagesEnabled });
    assert.deepEqual([unparsed.kind, unparsed.model.grade, unparsed.guard.badgeState, unparsed.guard.canShowPassingGrade], ['page', null, 'NOT CHECKED', false]);
    assert.match(unparsed.guard.disclosure, /3 file\(s\) could not be parsed/);

    let dbCalls = 0;
    for (const bad of ['127.0.0.1', '169.254.169.254', '10.0.0.1', '::1', 'localhost', 'metadata.google.internal', 'printer.local', '../etc', 'example.com:8080']) {
      assert.deepEqual(await resolveSiteGradePage({ domain: bad, env: { GATETEST_GRADE_PAGES_ENABLED: '1' }, getSql: () => { dbCalls += 1; return makeSiteSql(makePublicSiteRow()); }, isEnabled: gradePagesEnabled }), { kind: 'not_found' }, bad);
    }
    assert.equal(dbCalls, 0);
    for (const hidden of [makePublicSiteRow({ visibility: 'private' }), makePublicSiteRow({ explicitly_requested: false }), makePublicSiteRow({ opted_out: true })]) {
      assert.deepEqual(await resolveSiteGradePage({ domain: 'example.com', env: { GATETEST_GRADE_PAGES_ENABLED: '1' }, getSql: () => makeSiteSql(hidden), isEnabled: gradePagesEnabled }), { kind: 'not_found' });
    }
  });
});

describe('GT-D.8 POST /api/grade/rescan (dark flag, CSRF, IP/target limits, isPublicRepo gate, honest 501 site, fixed trust: untrusted)', () => {
  function loadRescan({ csrf = true, ipAllowed = true, isPublic = () => true, cooldownMap = new Map(), enqueued = [] } = {}) {
    return loadTsRoute('app/api/grade/rescan/route.ts', {
      'next/server': NEXT_SERVER,
      '@/app/lib/db': { getDb: () => () => Promise.resolve([]) },
      '@/app/lib/password-auth-http': { csrfOk: () => csrf },
      '@/app/lib/scan-history-store': { isPublicRepo: async (_sql, o, r) => isPublic(o, r), SCAN_HOSTS: ['github.com'] },
      '@/app/lib/db-rate-limit': {
        dbLimiter: ({ namespace }) => (namespace === 'grade-rescan-ip'
          ? { guard: async () => (ipAllowed ? { allowed: true } : { allowed: false, status: 429, headers: { 'Retry-After': '60' } }) }
          : { limiter: { check: async (k) => { const n = (cooldownMap.get(k) || 0) + 1; cooldownMap.set(k, n); return { allowed: n <= 1, resetMs: 900_000 }; } } }),
      },
      '@/app/lib/scan-queue-store': { enqueueScan: async (opts) => { enqueued.push(opts); return { duplicate: false, id: enqueued.length }; } },
    });
  }

  it('dark flag returns 404; CSRF/IP/SSRF rejected; valid site returns honest 501 not_checked without enqueueing', async () => {
    for (const flagVal of [undefined, '0']) {
      await withFlag(flagVal, async () => {
        const enqueued = [];
        const res = await loadRescan({ enqueued }).POST(makeJsonReq({ kind: 'repo', owner: 'acme', repo: 'widget' }));
        assert.deepEqual([res.status, res.headers.get('cache-control'), enqueued.length], [404, 'private, no-store', 0]);
      });
    }
    await withFlag('1', async () => {
      const enqueued = [];
      const cooldownMap = new Map();
      assert.equal((await loadRescan({ csrf: false, enqueued }).POST(makeJsonReq({ kind: 'repo', owner: 'acme', repo: 'widget' }))).status, 403);
      assert.equal((await loadRescan({ ipAllowed: false, enqueued }).POST(makeJsonReq({ kind: 'repo', owner: 'acme', repo: 'widget' }))).status, 429);

      const { POST } = loadRescan({ enqueued, cooldownMap });
      for (const payload of [
        { kind: 'site', domain: '127.0.0.1' }, { kind: 'site', domain: '169.254.169.254' }, { kind: 'site', domain: 'localhost' },
        { kind: 'site', domain: 'metadata.google.internal' }, { kind: 'site', domain: '../etc/passwd' },
        { kind: 'repo', owner: 'acme', repo: '../secret' }, { kind: 'repo', owner: 'acme', repo: 'a..b' }, { kind: 'other', domain: 'example.com' },
      ]) {
        const res = await POST(makeJsonReq(payload));
        assert.deepEqual([res.status, res.headers.get('cache-control')], [400, 'private, no-store'], JSON.stringify(payload));
      }
      const siteNotWired = await POST(makeJsonReq({ kind: 'site', domain: 'example.com' }));
      assert.deepEqual([siteNotWired.status, siteNotWired.body.state, siteNotWired.body.code, siteNotWired.headers.get('cache-control')], [501, 'not_checked', 'site_rescan_not_wired', 'private, no-store']);
      assert.deepEqual([enqueued.length, cooldownMap.size], [0, 0]);
    });
  });

  it('private repo fails closed with 404 BEFORE consuming cooldown; public repo forces trust:"untrusted" and case-insensitive cooldown', async () => {
    await withFlag('1', async () => {
      let pub = false;
      const enqueued = [];
      const cooldownMap = new Map();
      const { POST } = loadRescan({ isPublic: () => pub, cooldownMap, enqueued });

      const priv = await POST(makeJsonReq({ kind: 'repo', owner: 'acme', repo: 'widget' }));
      assert.deepEqual([priv.status, priv.body.code, priv.headers.get('cache-control'), cooldownMap.size, enqueued.length], [404, 'not_found', 'private, no-store', 0, 0]);

      pub = true;
      const repoRes = await POST(makeJsonReq({ kind: 'repo', owner: 'acme', repo: 'widget', trust: 'trusted' }));
      assert.deepEqual([repoRes.status, repoRes.headers.get('cache-control'), repoRes.body.trust, enqueued[0].repository, enqueued[0].metadata.trust, enqueued[0].metadata.tier, enqueued[0].metadata.url], [202, 'private, no-store', 'untrusted', 'acme/widget', 'untrusted', 'quick', 'https://github.com/acme/widget']);
      assert.match(enqueued[0].triggeredBy, /^grade-rescan:[0-9a-f]{16}$/);

      const mixedCaseDup = await POST(makeJsonReq({ kind: 'repo', owner: 'Acme', repo: 'Widget' }));
      assert.deepEqual([mixedCaseDup.status, mixedCaseDup.body.code, mixedCaseDup.headers.get('cache-control')], [429, 'target_cooldown', 'private, no-store']);
      assert.ok(Number(mixedCaseDup.headers.get('retry-after')) > 0);
    });
  });
});

describe('GT-D.8 end-to-end integration: real runWorkerTick + isPublicRepo + resolveGradePage', () => {
  it('grade-rescan runs trust:"untrusted" + tier:"quick", preserves public visibility, and surfaces on /r/; control api row writes NOT_CHECKED', async () => {
    const repoHash = store.hashRepoUrl('https://github.com/acme/widget');
    const history = [{ repo_hash: repoHash, visibility: 'public', scanned_at: '2026-12-01T00:00:00Z', visibility_observed_at: '2026-12-01T00:00:00Z' }];
    const queueRows = [{
      id: 1, repository: 'acme/widget', sha: '1111111', host: 'github', status: 'done', completed_at: '2026-12-01T00:00:00Z', metadata: {},
      result_json: { modules: [{ name: 'syntax', status: 'passed' }, { name: 'secrets', status: 'failed' }], findings: [{ module: 'secrets', severity: 'error', message: 'old' }], summary: { trust: { mode: 'untrusted' } } },
    }];
    const historyInserts = [];
    const sql = async (strings, ...vals) => {
      const text = strings.join('?');
      if (/INSERT INTO scan_history/i.test(text)) {
        const vis = vals.find((v) => v === 'public' || v === 'private' || v === 'not checked') || 'not checked';
        historyInserts.push({ text, vis });
        history.push({ repo_hash: vals[0], visibility: vis, scanned_at: new Date().toISOString(), visibility_observed_at: new Date().toISOString() });
        return [];
      }
      if (/FROM scan_history/i.test(text)) {
        const latest = [...history].reverse().find((r) => r.repo_hash === vals[0]);
        if (!latest) return [];
        if (text.includes("visibility = 'public'") && latest.visibility !== 'public') return [];
        return [latest];
      }
      if (/FROM scan_queue/i.test(text)) {
        const slug = String(vals[0] || '').toLowerCase();
        const matches = queueRows.filter((r) => r.status === 'done' && r.repository.toLowerCase() === slug
          && (r.host === 'github' || (r.host === 'api' && r.metadata && r.metadata.requestKind === 'grade-rescan' && r.metadata.targetKind === 'repo')));
        return matches.sort((a, b) => Date.parse(b.completed_at) - Date.parse(a.completed_at)).slice(0, 1);
      }
      return [];
    };

    const rescanJob = {
      id: 2, event_id: 'grade-rescan:repo:deadbeef', repository: 'acme/widget', sha: 'HEAD', host: 'api', attempts: 1,
      metadata: { url: 'https://github.com/acme/widget', requestKind: 'grade-rescan', targetKind: 'repo', tier: 'quick', trust: 'untrusted', explicitlyRequested: true },
    };
    const seen = [];
    const queueStore = {
      reclaimStuck: async () => [],
      claimNextJobOutcome: async () => ({ job: rescanJob, deferred: null, concurrency: 2 }),
      markDone: async (id, result) => {
        queueRows.push({ id, repository: rescanJob.repository, sha: '2222222', host: 'api', status: 'done', completed_at: '2026-12-10T12:00:00Z', metadata: rescanJob.metadata, result_json: result });
        return { updated: true };
      },
      markFailed: async () => ({ updated: true }),
      markNotChecked: async () => ({ updated: true }),
      heartbeatSlot: async () => true,
    };
    const tick = await runWorkerTick({
      sql, queueStore, tier: 'deterministic',
      runScan: async (url, runTier, opts) => {
        seen.push({ url, runTier, optTrust: opts && opts.trust, scoped: scopedTrust() });
        return { status: 'complete', modules: [{ name: 'syntax', status: 'passed' }, { name: 'secrets', status: 'passed' }], findings: [], engineMeta: { trust: { mode: scopedTrust() } }, totalModules: 2, completedModules: 2, totalIssues: 0, totalFixed: 0, duration: 12 };
      },
    });
    assert.deepEqual([tick.ok, tick.ran], [true, 2]);
    assert.deepEqual(seen, [{ url: 'https://github.com/acme/widget', runTier: 'quick', optTrust: 'untrusted', scoped: 'untrusted' }]);
    assert.equal(historyInserts.length, 0, 'grade-rescan must NOT write VISIBILITY.NOT_CHECKED into scan_history');
    assert.equal(await store.isPublicRepo(sql, 'acme', 'widget', 'github.com'), true);

    const page = await resolveGradePage({ owner: 'acme', repo: 'widget', env: { GATETEST_GRADE_PAGES_ENABLED: '1' }, getSql: () => sql });
    assert.deepEqual([page.kind, page.model.grade, page.model.score, page.model.untrusted], ['page', 'A', 100, true]);

    // Negative controls: real engineMeta.trust trusted mode or conflicting engineMeta/summary trust fails closed
    const trustedEngine = modelFromRow({ repository: 'acme/widget', sha: '3333333', completed_at: '2026-12-10T12:00:00Z', result_json: { modules: [{ name: 'syntax', status: 'passed' }], findings: [], engineMeta: { trust: { mode: 'trusted' } } } });
    const conflicting = modelFromRow({ repository: 'acme/widget', sha: '3333333', completed_at: '2026-12-10T12:00:00Z', result_json: { modules: [{ name: 'syntax', status: 'passed' }], findings: [], engineMeta: { trust: { mode: 'trusted' } }, summary: { trust: { mode: 'untrusted' } } } });
    assert.deepEqual([trustedEngine.grade, trustedEngine.untrusted, conflicting.grade, conflicting.untrusted], [null, false, null, false]);

    // Control: a non-grade-rescan api job DOES write NOT_CHECKED to scan_history
    const plainApiJob = { id: 3, event_id: 'api:1', repository: 'acme/widget', sha: 'HEAD', host: 'api', attempts: 1, metadata: { url: 'https://github.com/acme/widget' } };
    await runWorkerTick({
      sql, tier: 'deterministic',
      queueStore: { ...queueStore, claimNextJobOutcome: async () => ({ job: plainApiJob, deferred: null, concurrency: 2 }), markDone: async () => ({ updated: true }) },
      runScan: async () => ({ status: 'complete', modules: [{ name: 'syntax', status: 'passed' }], findings: [], totalModules: 1, completedModules: 1, totalIssues: 0, totalFixed: 0, duration: 5 }),
    });
    assert.equal(historyInserts.length, 1);
    assert.equal(await store.isPublicRepo(sql, 'acme', 'widget', 'github.com'), false);
  });
});

describe('GT-D.8 GET /api/grade/og (dark flag, SVG card, real hex colors, NOT CHECKED, XML escaping, sandbox CSP)', () => {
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

  it('dark flag returns 404 + no-store; flag on renders deterministic SVG (sandbox CSP + real hex colors) and NOT CHECKED', async () => {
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
        assert.deepEqual([miss.status, /no-store/.test(miss.headers.get('cache-control'))], [404, true], qs);
      }
      const escaped = await GET(makeGetReq('kind=repo&owner=acme&repo=widget'));
      assert.equal(escaped.status, 200);
      assert.ok(!escaped.body.includes('<script>') && escaped.body.includes('&lt;script&gt;') && escaped.body.includes('stroke="dimgray"'));
    });
  });
});

describe('GT-D.8 badge-embed.js flag-gated link target & static hygiene', () => {
  it('flag off keeps /score/<owner>/<repo>; flag on links to /r/<owner>/<repo>; zero vendor/XSS/OSS strings', async () => {
    await withFlag(undefined, () => {
      assert.equal(badgeEmbed.isGradePagesEnabled(), false);
      for (const s of [badgeEmbed.badgeLinkTarget('acme/widget'), badgeEmbed.badgeMarkdown('acme/widget'), badgeEmbed.badgeHtml('acme/widget'), badgeEmbed.badgeRst('acme/widget')]) assert.match(s, /\/score\/acme\/widget\?ref=badge/);
    });
    await withFlag('1', () => {
      assert.equal(badgeEmbed.isGradePagesEnabled(), true);
      for (const s of [badgeEmbed.badgeLinkTarget('acme/widget'), badgeEmbed.badgeMarkdown('acme/widget'), badgeEmbed.badgeHtml('acme/widget'), badgeEmbed.badgeRst('acme/widget')]) assert.match(s, /\/r\/acme\/widget\?ref=badge/);
    });
    for (const rel of ['website/app/components/GradeRescanButton.tsx', 'website/app/r/[owner]/[repo]/page.tsx', 'website/app/api/grade/rescan/route.ts', 'website/app/api/grade/og/route.ts', 'website/app/lib/badge-embed.js']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.doesNotMatch(src, /dangerouslySetInnerHTML|claude|anthropic|openai|GateTest Limited|\bopen[- ]source\b/i, rel);
    }
  });
});
