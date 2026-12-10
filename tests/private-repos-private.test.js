'use strict';

/**
 * Private repositories are private (Craig 2026-11-21: "private repos are private that means scores also
 * everything on a private repo needs to be private").
 *
 * Measured defect: scan_history recorded no visibility, so /api/score, /score/:owner/:repo and both badges served
 * any repository's score, grade and issue count to anyone, with no rate limit.
 *
 * Control pair for every public read: a PUBLIC scan is served; a private scan, an unknown-visibility row (every
 * row from before migration 0008 is one) and a repository never scanned are NOT, and the last three answer
 * byte-identically so existence does not leak. Handler level: the real GET of each route, with the database
 * doubled by a tiny interpreter of the one query shape the store sends.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsRoute, WEB, ROOT } = require('./helpers/load-ts-route');
const ledger = require('./helpers/schema-ledger');

const store = require(path.join(WEB, 'app', 'lib', 'scan-history-store.js'));
const { hashRepoUrl, repoUrlFor, storedVisibility, VISIBILITY_SCHEMA_VERSION } = store;

const NOW = Date.now();
const SCANNED = new Date(NOW - 3600e3).toISOString();

function historyRow(ownerRepo, visibility, extra = {}) {
  return {
    repo_hash: hashRepoUrl(repoUrlFor('github.com', ownerRepo)),
    tier: 'full', total_issues: 4, total_modules: 10,
    module_summary: [{ name: 'a', status: 'passed' }, { name: 'b', status: 'failed' }],
    scannedAt: SCANNED,
    ...(visibility === undefined ? {} : { visibility }),
    ...extra,
  };
}

/**
 * The database double. For scan_history it does what the store's SQL says: the newest row for the hash, kept only
 * when the text carries `visibility = 'public'` (delete that clause from the store and the private cases fail).
 */
function fakeDb(history, scans = []) {
  const queries = [];
  const sql = async (strings, ...values) => {
    const text = strings.join('?');
    queries.push(text);
    if (text.includes('DISTINCT ON (repo_hash)')) {
      // The public-stats statement: repositories whose NEWEST row is public, and every scan of theirs.
      const newest = new Map();
      for (const r of [...history].sort((x, y) => (x.scannedAt < y.scannedAt ? 1 : -1))) if (!newest.has(r.repo_hash)) newest.set(r.repo_hash, r);
      const open = new Set([...newest.values()].filter((r) => (text.includes("latest.visibility = 'public'") ? r.visibility === 'public' : true)).map((r) => r.repo_hash));
      const mine = history.filter((r) => open.has(r.repo_hash));
      return [{ scans: mine.length, repos: open.size }];
    }
    if (text.includes('FROM scan_history')) {
      const mine = history.filter((r) => r.repo_hash === values[0]).sort((a, b) => (a.scannedAt < b.scannedAt ? 1 : -1));
      const latest = mine.slice(0, 1);
      return text.includes("visibility = 'public'") ? latest.filter((r) => r.visibility === 'public') : latest;
    }
    if (text.includes('FROM scans')) return scans;
    return [];
  };
  sql.queries = queries;
  return sql;
}

const nextServer = { NextResponse: class NextResponse {
  constructor(body, init) { this.body = body; this.status = (init && init.status) || 200; this.headers = (init && init.headers) || {}; }
  static json(body, init) { return new NextResponse(JSON.stringify(body), { ...(init || {}), headers: { 'content-type': 'json', ...((init && init.headers) || {}) } }); }
} };

const req = (url, headers = {}) => ({ url, headers: new Headers(headers), nextUrl: new URL(url) });
const snap = (r) => JSON.stringify({ status: r.status, body: r.body, headers: r.headers });

function publicScoreLib(sql) {
  return loadTsRoute('app/lib/public-score.ts', { '@/app/lib/db-driver.js': { createSql: () => sql } });
}

function scoreRoute(sql, limiter = async () => ({ allowed: true })) {
  return loadTsRoute('app/api/score/route.ts', {
    'next/server': nextServer,
    '@/app/lib/public-score': publicScoreLib(sql),
    '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: limiter }) },
  });
}

const saved = {};
beforeEach(() => {
  ledger.at(VISIBILITY_SCHEMA_VERSION);
  saved.DATABASE_URL = process.env.DATABASE_URL; saved.CRON_SECRET = process.env.CRON_SECRET;
  process.env.DATABASE_URL = 'postgres://fake';
  delete process.env.CRON_SECRET;
});
afterEach(() => {
  ledger.reset();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

const U = 'http://t.test/api/score?owner=acme&repo=';

describe('GET /api/score serves public repositories only', () => {
  it('control: a public scan is readable (score, grade, issue count)', async () => {
    const { GET } = scoreRoute(fakeDb([historyRow('acme/open', 'public')]));
    const r = await GET(req(`${U}open`));
    const body = JSON.parse(r.body);
    assert.equal(r.status, 200);
    assert.equal(typeof body.score, 'number');
    assert.ok(body.grade);
    assert.equal(body.lastScan.issues, 4);
  });

  it('a private scan is not readable, and answers byte-identically to a repository never scanned', async () => {
    const { GET } = scoreRoute(fakeDb([historyRow('acme/secret', 'private')]));
    const priv = await GET(req(`${U}secret`));
    const unscanned = await scoreRoute(fakeDb([])).GET(req(`${U}secret`));
    assert.equal(JSON.parse(priv.body).score, null);
    assert.equal(snap(priv), snap(unscanned));
    assert.doesNotMatch(priv.body, /issues|scannedAt|tier|grade":"[A-F]/);
  });

  it('an unknown-visibility row (no column value, as every pre-0008 row reads) is not readable', async () => {
    const { GET } = scoreRoute(fakeDb([historyRow('acme/old', undefined), historyRow('acme/odd', 'not checked'), historyRow('acme/nul', null)]));
    for (const name of ['old', 'odd', 'nul']) {
      const unscanned = snap(await scoreRoute(fakeDb([])).GET(req(`${U}${name}`)));
      assert.equal(snap(await GET(req(`${U}${name}`))), unscanned, name);
    }
  });

  it('the badge of a private or unscanned repository is the same neutral image (no score, no scan hint)', async () => {
    const priv = await scoreRoute(fakeDb([historyRow('acme/secret', 'private')])).GET(req(`${U}secret&format=badge`));
    const none = await scoreRoute(fakeDb([])).GET(req(`${U}secret&format=badge`));
    assert.equal(snap(priv), snap(none));
    assert.match(priv.body, /\?/);
    assert.doesNotMatch(priv.body, /GateTest [A-F] \(/);
    const pub = await scoreRoute(fakeDb([historyRow('acme/open', 'public')])).GET(req(`${U}open&format=badge`));
    assert.match(pub.body, /GateTest [A-F] \(\d+\/100\)/);
  });

  it('a repository that went private stops being served, even with an older public row', async () => {
    const older = historyRow('acme/flip', 'public', { scannedAt: new Date(NOW - 9e6).toISOString() });
    const newer = historyRow('acme/flip', 'private');
    const none = snap(await scoreRoute(fakeDb([])).GET(req(`${U}flip`)));
    assert.equal(snap(await scoreRoute(fakeDb([older, newer])).GET(req(`${U}flip`))), none);
  });

  it('a client-supplied private=false / visibility=public can not flip a private row', async () => {
    const { GET } = scoreRoute(fakeDb([historyRow('acme/secret', 'private')]));
    const none = snap(await scoreRoute(fakeDb([])).GET(req(`${U}secret`)));
    for (const q of ['&private=false', '&visibility=public', '&public=1', '&isPublic=true']) {
      assert.equal(snap(await GET(req(`${U}secret${q}`))), none, q);
    }
    assert.doesNotMatch(fs.readFileSync(path.join(WEB, 'app/api/score/route.ts'), 'utf8'), /get\(["'](private|visibility|public)/i);
  });

  it('the SQL itself filters on visibility (not only the route)', async () => {
    const sql = fakeDb([historyRow('acme/open', 'public')]);
    await scoreRoute(sql).GET(req(`${U}open`));
    assert.ok(sql.queries.some((q) => q.includes('FROM scan_history') && q.includes("visibility = 'public'")));
  });

  const denied = async () => ({ allowed: false, status: 429, body: { error: 'Too many requests' } });

  it('the JSON is rate limited: a refused request carries the limiter status and no score', async () => {
    const r = await scoreRoute(fakeDb([historyRow('acme/open', 'public')]), denied).GET(req(`${U}open`));
    assert.equal(r.status, 429);
    assert.doesNotMatch(r.body, /score|grade/);
  });

  it('the badge is exempt from the limit (README images come through shared proxy IPs) and a limited-looking client still gets the neutral image for a private repo', async () => {
    const none = await scoreRoute(fakeDb([]), denied).GET(req(`${U}secret&format=badge`));
    const priv = await scoreRoute(fakeDb([historyRow('acme/secret', 'private')]), denied).GET(req(`${U}secret&format=badge`));
    assert.equal(none.status, 200);
    assert.equal(snap(priv), snap(none));
    const pub = await scoreRoute(fakeDb([historyRow('acme/open', 'public')]), denied).GET(req(`${U}open&format=badge`));
    assert.equal(pub.status, 200);
    assert.match(pub.body, /GateTest [A-F] \(/);
  });

  it('public responses are cached for a minute at most, so a repository that turns private stops showing', async () => {
    const badge = await scoreRoute(fakeDb([historyRow('acme/open', 'public')])).GET(req(`${U}open&format=badge`));
    const neutral = await scoreRoute(fakeDb([])).GET(req(`${U}open&format=badge`));
    for (const r of [badge, neutral]) assert.match(r.headers['Cache-Control'], /max-age=60, s-maxage=60/);
    const src = [
      'app/badge/[owner]/[repo]/route.ts', 'app/api/badge/[repo]/route.ts', 'app/api/score/route.ts',
    ].map((f) => fs.readFileSync(path.join(WEB, f), 'utf8')).join('\n');
    assert.doesNotMatch(src, /max-age=(300|3600)/);
  });

  it('there is no secret bypass: no header check in the route, no fetch and no CRON_SECRET in the page', () => {
    const route = fs.readFileSync(path.join(WEB, 'app/api/score/route.ts'), 'utf8');
    const page = fs.readFileSync(path.join(WEB, 'app/score/[owner]/[repo]/page.tsx'), 'utf8');
    assert.doesNotMatch(route, /CRON_SECRET|x-gatetest-internal|timingSafeEqual/);
    assert.doesNotMatch(page, /CRON_SECRET|x-gatetest-internal|fetch\(/);
    assert.match(page, /publicScoreFor/);
  });

  it('the page reads the same public-only path as the API: a private repo is the unscanned body', async () => {
    const lib = publicScoreLib(fakeDb([historyRow('acme/secret', 'private'), historyRow('acme/open', 'public')]));
    assert.deepEqual(await lib.publicScoreFor('acme', 'secret', 'github.com'), lib.noPublicScore('acme', 'secret'));
    assert.equal(typeof (await lib.publicScoreFor('acme', 'open', 'github.com')).score, 'number');
  });
});

describe('the score page gives a private repository the unscanned copy', () => {
  const page = fs.readFileSync(path.join(WEB, 'app/score/[owner]/[repo]/page.tsx'), 'utf8');
  it('says scores are for public repositories and never tells scanned from unscanned', () => {
    assert.match(page, /Scores are shown only for public repositories/);
    assert.doesNotMatch(page, /hasn&apos;t been scanned yet/);
    assert.doesNotMatch(page, /Public quality score/);
  });
});

describe('badges read `scans` only for a public repository', () => {
  const scansRow = [{ repo_url: 'https://github.com/acme/open', score: 91, results: [{ issues: 2 }], completed_at: SCANNED }];
  const badgeMocks = (sql) => ({
    'next/server': nextServer,
    '@/app/lib/db': { getDb: () => sql },
    '@/app/lib/badge-svg': {
      scoreToGrade: (s) => ({ letter: s >= 90 ? 'A' : 'B', color: '#fff', bgColor: '#000' }),
      renderBadge: (...a) => JSON.stringify(a),
      relativeTimeShort: () => '1h ago',
    },
    '@/app/lib/site-url': { siteUrl: (p = '') => `https://t.test${p}` },
    '@/app/lib/flake-badge': { flakeSegment: () => ({ text: 'flake not measured', measured: false }) },
    '../../../lib/db': { getDb: () => sql },
    '../../../lib/badge-svg': { scoreToGrade: () => ({ letter: 'A', color: '#fff', bgColor: '#000' }), renderBadge: (...a) => JSON.stringify(a) },
  });
  const pathBadge = (sql) => loadTsRoute('app/badge/[owner]/[repo]/route.ts', badgeMocks(sql)).GET;
  const queryBadge = (sql) => loadTsRoute('app/api/badge/[repo]/route.ts', badgeMocks(sql)).GET;
  const ctx = (owner, repo) => ({ params: Promise.resolve({ owner, repo }) });

  it('control: /badge/:owner/:repo for a public repository shows the grade', async () => {
    const r = await pathBadge(fakeDb([historyRow('acme/open', 'public')], scansRow))(req('http://t.test/badge/acme/open'), ctx('acme', 'open'));
    assert.match(r.body, /"A"/);
  });
  it('/badge/:owner/:repo for a private or unknown repository equals the unscanned badge', async () => {
    const none = snap(await pathBadge(fakeDb([], scansRow))(req('http://t.test/badge/acme/x'), ctx('acme', 'x')));
    for (const vis of ['private', undefined, 'not checked']) {
      const r = await pathBadge(fakeDb([historyRow('acme/x', vis)], scansRow))(req('http://t.test/badge/acme/x'), ctx('acme', 'x'));
      assert.equal(snap(r), none, String(vis));
      assert.doesNotMatch(r.body, /"A"|issue/);
    }
  });
  it('control: /api/badge?repo=owner/name for a public repository shows the grade', async () => {
    const r = await queryBadge(fakeDb([historyRow('acme/open', 'public')], scansRow))(req('http://t.test/api/badge?repo=acme/open'));
    assert.match(r.body, /A \(91\)/.test(r.body) ? /A \(91\)/ : /"A"/);
  });
  it('/api/badge for a private repository equals the unscanned badge; a bare name never matches', async () => {
    const none = snap(await queryBadge(fakeDb([], scansRow))(req('http://t.test/api/badge?repo=acme/x')));
    const priv = await queryBadge(fakeDb([historyRow('acme/x', 'private')], scansRow))(req('http://t.test/api/badge?repo=acme/x'));
    assert.equal(snap(priv), none);
    assert.doesNotMatch(priv.body, /A \(|91/);
    const bare = await queryBadge(fakeDb([historyRow('acme/open', 'public')], scansRow))(req('http://t.test/api/badge?repo=open'));
    assert.match(bare.body, /not scanned/);
  });
});

describe('badges match the exact repository, not a suffix of another', () => {
  const mk = (rows, hist) => {
    const mocks = {
      'next/server': nextServer,
      '@/app/lib/db': { getDb: () => fakeDb(hist, rows) },
      '@/app/lib/badge-svg': { scoreToGrade: (n) => ({ letter: n >= 90 ? 'A' : 'B', color: '#fff', bgColor: '#000' }), renderBadge: (...a) => JSON.stringify(a), relativeTimeShort: () => 'now' },
      '@/app/lib/site-url': { siteUrl: (p = '') => `https://t.test${p}` },
      '@/app/lib/flake-badge': { flakeSegment: () => ({ text: 'x', measured: false }) },
      '../../../lib/db': { getDb: () => fakeDb(hist, rows) },
      '../../../lib/badge-svg': { scoreToGrade: () => ({ letter: 'A', color: '#fff', bgColor: '#000' }), renderBadge: (...a) => JSON.stringify(a) },
    };
    return {
      path: loadTsRoute('app/badge/[owner]/[repo]/route.ts', mocks).GET,
      query: loadTsRoute('app/api/badge/[repo]/route.ts', mocks).GET,
    };
  };
  const row = (repo_url, score) => ({ repo_url, score, results: [{ issues: 1 }], completed_at: SCANNED });
  const ctx = { params: Promise.resolve({ owner: 'owner', repo: 'name' }) };
  const hist = [historyRow('owner/name', 'public'), historyRow('xowner/name', 'private')];

  it('control: the public repository\'s own scan row is read', async () => {
    const { path: p, query } = mk([row('https://github.com/owner/name', 95)], hist);
    assert.match((await p(req('http://t.test/badge/owner/name'), ctx)).body, /"A"/);
    assert.match((await query(req('http://t.test/api/badge?repo=owner/name'))).body, /A \(95\)|"A"/);
  });
  it('a private xowner/name scan (url ends in owner/name) never supplies the public owner/name grade', async () => {
    const { path: p, query } = mk([row('https://github.com/xowner/name', 99)], hist);
    const unscanned = mk([], hist);
    const a = await p(req('http://t.test/badge/owner/name'), ctx);
    assert.equal(a.body, (await unscanned.path(req('http://t.test/badge/owner/name'), ctx)).body);
    assert.doesNotMatch(a.body, /"A"/);
    const b = await query(req('http://t.test/api/badge?repo=owner/name'));
    assert.equal(b.body, (await unscanned.query(req('http://t.test/api/badge?repo=owner/name'))).body);
    assert.match(b.body, /not scanned/);
  });
  it('spellings of the same URL (.git, trailing slash, case) are still that repository', () => {
    const { repoUrlIsRepo } = store;
    for (const u of ['https://github.com/Owner/Name.git', 'http://github.com/owner/name/', 'git@github.com:owner/name.git']) assert.equal(repoUrlIsRepo(u, 'owner', 'name'), true, u);
    for (const u of ['https://github.com/xowner/name', 'https://github.com/owner/name-extra', 'https://gitlab.com/owner/name', null, 42]) assert.equal(repoUrlIsRepo(u, 'owner', 'name'), false, String(u));
  });
});

describe('/api/stats/public counts public repositories only', () => {
  const statsRoute = (sql) => loadTsRoute('app/api/stats/public/route.ts', {
    'next/server': nextServer,
    '@/app/lib/db': { getDb: () => sql },
    '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
    '@/app/lib/adoption-events': { weeklyAdoption: async () => ({ state: 'not_checked', reason: 't' }) },
  });
  it('control: public repositories and their scans are counted', async () => {
    const r = await statsRoute(fakeDb([historyRow('a/one', 'public'), historyRow('a/one', 'public', { scannedAt: new Date(NOW - 5e6).toISOString() }), historyRow('b/two', 'public')])).GET(req('http://t/api/stats/public'));
    const body = JSON.parse(r.body);
    assert.equal(body.repos_scanned, 2);
    assert.equal(body.scans_completed, 3);
  });
  it('private, unknown and went-private repositories add nothing to any figure; no score aggregate mixes them in', async () => {
    const hist = [historyRow('a/open', 'public'), historyRow('p/priv', 'private'), historyRow('u/old', undefined),
      historyRow('f/flip', 'public', { scannedAt: new Date(NOW - 9e6).toISOString() }), historyRow('f/flip', 'private')];
    const body = JSON.parse((await statsRoute(fakeDb(hist)).GET(req('http://t/api/stats/public'))).body);
    assert.deepEqual([body.repos_scanned, body.scans_completed, body.scans_total], [1, 1, 1]);
    assert.equal(body.avg_score, null);
    assert.equal(body.avg_score_state, 'not_checked');
  });
  it('the SQL filters on the newest row being public, and reads no scans table', async () => {
    const sql = fakeDb([historyRow('a/open', 'public')]);
    await statsRoute(sql).GET(req('http://t/api/stats/public'));
    assert.ok(sql.queries.some((q) => q.includes("latest.visibility = 'public'")));
    assert.ok(!sql.queries.some((q) => /FROM scans\b/.test(q)));
  });
});

describe('a push scan carries the signed payload visibility', () => {
  const { extractGitHubEvent } = require(path.join(WEB, 'app/lib/github-events.js'));
  const push = (repository) => extractGitHubEvent('push', 'd1', { after: 'a'.repeat(40), before: 'b'.repeat(40), ref: 'refs/heads/main', repository: { full_name: 'acme/r', ...repository } });
  it('private:false is public, private:true is private, absent or odd is not checked (so private)', () => {
    assert.equal(push({ private: false }).payload.visibility, 'public');
    assert.equal(push({ private: true }).payload.visibility, 'private');
    for (const odd of [{}, { private: 'false' }, { private: null }, { private: 0 }]) assert.equal(push(odd).payload.visibility, 'not checked', JSON.stringify(odd));
  });
});

describe('before migration 0008 has run nothing is lost and nothing leaks', () => {
  it('a read treats every row as private (no query, no throw), and the stats say zero', async () => {
    ledger.at(VISIBILITY_SCHEMA_VERSION - 1);
    const sql = fakeDb([historyRow('acme/open', 'public')]);
    assert.equal(await store.getLatestScanForRepo(sql, 'acme', 'open'), null);
    assert.deepEqual(await store.getPublicScanStats(sql), { scans: 0, repos: 0, ready: false });
    assert.equal(sql.queries.length, 0);
  });
  it('a write still succeeds, without the missing column', async () => {
    ledger.at(VISIBILITY_SCHEMA_VERSION - 1);
    const seen = [];
    const sql = async (strings, ...values) => { seen.push({ text: strings.join('?'), values }); return [{ id: 7 }]; };
    const out = await store.saveScanResult({ sql, repoUrl: 'https://github.com/acme/r', tier: 'full', totalIssues: 1, totalModules: 1, visibility: 'public' });
    assert.equal(out.id, 7);
    assert.doesNotMatch(seen[0].text, /visibility/);
  });
});

describe('what is stored: only the host-stated literal "public" is public', () => {
  it('storedVisibility treats everything but the string public as private', () => {
    assert.equal(storedVisibility('public'), 'public');
    for (const v of ['private', 'not checked', 'Public', 'PUBLIC', false, true, 'false', 0, null, undefined, {}]) assert.equal(storedVisibility(v), 'private', String(v));
  });

  it('saveScanResult writes the visibility column; a missing or odd value is stored private', async () => {
    const seen = [];
    const sql = async (strings, ...values) => { seen.push({ text: strings.join('?'), values }); return [{ id: 1 }]; };
    const base = { sql, repoUrl: 'https://github.com/acme/r', tier: 'full', totalIssues: 1, totalModules: 1 };
    await store.saveScanResult({ ...base, visibility: 'public' });
    await store.saveScanResult({ ...base });
    await store.saveScanResult({ ...base, visibility: 'false' });
    assert.ok(seen.every((c) => /visibility, visibility_observed_at\)/.test(c.text)));
    assert.deepEqual(seen.map((c) => c.values[c.values.length - 2]), ['private', 'private', 'private'], 'public without an observed time is stored private');
    await store.saveScanResult({ ...base, visibility: 'public', visibilityObservedAt: new Date(NOW).toISOString() });
    assert.equal(seen[3].values[seen[3].values.length - 2], 'public');
  });

  it('with the ledger unreadable a read is not served (schema not checked, never a guess)', async () => {
    ledger.at(0);
    await assert.rejects(store.getLatestScanForRepo(async () => [], 'a', 'b'), /schema not checked/);
    assert.equal(await store.isPublicRepo(async () => [], 'a', 'b'), false);
  });

  it('the worker states visibility on both history writes: the signed row for host jobs, never for an API row', () => {
    const w = fs.readFileSync(path.join(WEB, 'app/lib/scan-worker.js'), 'utf8');
    assert.match(w, /recordCompletedScan\(\{ sql, repoUrl: targetUrl, tier: runTier, scanResult, visibility: VISIBILITY\.NOT_CHECKED/);
    assert.match(w, /recordCompletedScan\(\{ sql, repoUrl, tier: scanTier, scanResult, visibility: jobRepoVisibility\(job\)/);
    assert.equal((w.match(/recordCompletedScan\(/g) || []).length, 2, 'a new caller must state its visibility');
  });

  it('migration 0008 adds the column private by default, additively', () => {
    const sqlText = fs.readFileSync(path.join(WEB, 'migrations/schema/0008_scan_history_visibility.sql'), 'utf8');
    assert.match(sqlText, /ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'private'/);
    assert.match(sqlText, /CHECK \(visibility IN \('public', 'private'\)\)/);
    assert.doesNotMatch(sqlText, /DROP|DELETE|TRUNCATE/i);
    assert.equal(VISIBILITY_SCHEMA_VERSION, 9);
    assert.ok(fs.existsSync(path.join(ROOT, 'website/migrations/schema/0008_scan_history_visibility.sql')));
  });
});
