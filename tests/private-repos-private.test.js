'use strict';

/**
 * Private repositories are private (Craig 2026-11-21: "private repos are private that means scores also
 * everything on a private repo needs to be private").
 *
 * Measured defect: scan_history recorded no visibility, so /api/score, /score/:owner/:repo and both badges served
 * any repository's score, grade and issue count to anyone, with no rate limit.
 *
 * Control pair for every public read: a PUBLIC scan is served; a private scan, an unknown-visibility row (every
 * row from before migration 0014 is one) and a repository never scanned are NOT, and the last three answer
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

function scoreRoute(sql, limiter = async () => ({ allowed: true })) {
  return loadTsRoute('app/api/score/route.ts', {
    'next/server': nextServer,
    '@/app/lib/db-driver.js': { createSql: () => sql },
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

  it('an unknown-visibility row (no column value, as every pre-0014 row reads) is not readable', async () => {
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

  it('is rate limited: a refused request carries the limiter status and no score', async () => {
    const denied = async () => ({ allowed: false, status: 429, body: { error: 'Too many requests' } });
    const r = await scoreRoute(fakeDb([historyRow('acme/open', 'public')]), denied).GET(req(`${U}open`));
    assert.equal(r.status, 429);
    assert.doesNotMatch(r.body, /score|grade/);
  });

  it('the server-side page fetch skips the limit only with the cron secret, and never the visibility gate', async () => {
    process.env.CRON_SECRET = 'cron-secret-xyz';
    const denied = async () => ({ allowed: false, status: 429, body: { error: 'Too many requests' } });
    const sql = fakeDb([historyRow('acme/open', 'public'), historyRow('acme/secret', 'private')]);
    const { GET } = scoreRoute(sql, denied);
    assert.equal((await GET(req(`${U}open`, { 'x-gatetest-internal': 'cron-secret-xyz' }))).status, 200);
    assert.equal((await GET(req(`${U}open`, { 'x-gatetest-internal': 'wrong' }))).status, 429);
    assert.equal((await GET(req(`${U}open`))).status, 429);
    const priv = await GET(req(`${U}secret`, { 'x-gatetest-internal': 'cron-secret-xyz' }));
    assert.equal(JSON.parse(priv.body).score, null);
    delete process.env.CRON_SECRET;
    assert.equal((await GET(req(`${U}open`, { 'x-gatetest-internal': '' }))).status, 429);
  });

  it('the page and the route spell the internal header the same', () => {
    const page = fs.readFileSync(path.join(WEB, 'app/score/[owner]/[repo]/page.tsx'), 'utf8');
    const route = fs.readFileSync(path.join(WEB, 'app/api/score/route.ts'), 'utf8');
    assert.match(page, /"x-gatetest-internal"/);
    assert.match(route, /INTERNAL_HEADER = "x-gatetest-internal"/);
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
  const scansRow = [{ score: 91, results: [{ issues: 2 }], completed_at: SCANNED }];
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
    assert.ok(seen.every((c) => /visibility\)/.test(c.text)));
    assert.deepEqual(seen.map((c) => c.values[c.values.length - 1]), ['public', 'private', 'private']);
  });

  it('with the ledger behind 0014 nothing is read or written (schema not checked, never a guess)', async () => {
    ledger.at(VISIBILITY_SCHEMA_VERSION - 1);
    await assert.rejects(store.getLatestScanForRepo(async () => [], 'a', 'b'), /schema not checked/);
    assert.equal(await store.isPublicRepo(async () => [], 'a', 'b'), false);
  });

  it('the worker states visibility on both history writes: the signed row for host jobs, never for an API row', () => {
    const w = fs.readFileSync(path.join(WEB, 'app/lib/scan-worker.js'), 'utf8');
    assert.match(w, /recordCompletedScan\(\{ sql, repoUrl: targetUrl, tier, scanResult, visibility: VISIBILITY\.NOT_CHECKED/);
    assert.match(w, /recordCompletedScan\(\{ sql, repoUrl, tier: scanTier, scanResult, visibility: jobRepoVisibility\(job\)/);
    assert.equal((w.match(/recordCompletedScan\(/g) || []).length, 2, 'a new caller must state its visibility');
  });

  it('migration 0014 adds the column private by default, additively', () => {
    const sqlText = fs.readFileSync(path.join(WEB, 'migrations/schema/0014_scan_history_visibility.sql'), 'utf8');
    assert.match(sqlText, /ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'private'/);
    assert.match(sqlText, /CHECK \(visibility IN \('public', 'private'\)\)/);
    assert.doesNotMatch(sqlText, /DROP|DELETE|TRUNCATE/i);
    assert.equal(VISIBILITY_SCHEMA_VERSION, 14);
    assert.ok(fs.existsSync(path.join(ROOT, 'website/migrations/schema/0014_scan_history_visibility.sql')));
  });
});
