'use strict';

/**
 * Privacy follow-ups (Craig 2026-11-21: "nothing thats private should show up in public"; unknown is private).
 * Each item is a control pair: the public answer that must still work, and the private/unknown/changed one that must
 * not, with private answers byte-identical to never-scanned.
 *
 *   1. a signed `repository` event writes a mark so a repository that went private (or away) stops being served at once
 *   2. GET /api/fixes lists public repositories only, with no name, hash, PR link or free text
 *   3. the public status time is rounded to the hour
 *   4. the limiter believes X-Forwarded-For only from a loopback or declared proxy
 *   5. score pages: malformed names are a 404; the README snippet and badge carry the host
 *   6. badge routes: github.com only, with the host-parity reason recorded
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsRoute, WEB, ROOT } = require('./helpers/load-ts-route');
const ledger = require('./helpers/schema-ledger');

const store = require(path.join(WEB, 'app', 'lib', 'scan-history-store.js'));
const events = require(path.join(WEB, 'app', 'lib', 'github-events.js'));
const { hashRepoUrl, repoUrlFor, VISIBILITY_SCHEMA_VERSION } = store;

const NOW = Date.now();
const iso = (offsetMs) => new Date(NOW + offsetMs).toISOString();
const hashOf = (ownerRepo, host = 'github.com') => hashRepoUrl(repoUrlFor(host, ownerRepo));
const row = (ownerRepo, visibility, scannedAt = iso(-3600e3), observed_at = null) => ({ observed_at,
  repo_hash: hashOf(ownerRepo), tier: 'full', total_issues: 4, total_modules: 10,
  module_summary: [{ name: 'a', status: 'passed' }, { name: 'b', status: 'failed' }], scannedAt, scanned_at: scannedAt, visibility,
});

/** The database: scan_history rows and repo_visibility_marks, interpreted the way the store's SQL says. */
function world(history = []) {
  const marks = [];
  const queries = [];
  const sql = async (strings, ...values) => {
    const text = strings.join('?');
    queries.push(text);
    if (text.includes('INSERT INTO repo_visibility_marks')) {
      marks.push({ repo_hash: values[0], reason: values[1], marked_at: new Date().toISOString() });
      return [];
    }
    if (text.includes('FROM scan_history')) {
      const newest = history.filter((r) => r.repo_hash === values[0]).sort((a, b) => (a.scannedAt < b.scannedAt ? 1 : -1)).slice(0, 1);
      return newest
        .filter((r) => r.visibility === 'public')
        .filter((r) => !text.includes('repo_visibility_marks') || !marks.some((m) => m.repo_hash === r.repo_hash && m.marked_at >= (r.observed_at || r.scannedAt)));
    }
    return [];
  };
  sql.marks = marks;
  sql.queries = queries;
  return sql;
}

function scoreLib(sql) {
  return loadTsRoute('app/lib/public-score.ts', { '@/app/lib/db-driver.js': { createSql: () => sql } });
}
const served = async (sql, ownerRepo) => {
  const [o, r] = ownerRepo.split('/');
  return (await scoreLib(sql).publicScoreFor(o, r, 'github.com')).score !== null;
};

const saved = {};
beforeEach(() => {
  ledger.at(VISIBILITY_SCHEMA_VERSION);
  saved.DATABASE_URL = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgres://fake';
});
afterEach(() => {
  ledger.reset();
  if (saved.DATABASE_URL === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved.DATABASE_URL;
});

// ── 1. the `repository` event ────────────────────────────────────────────────

const SECRET = 'test-gh-webhook-secret-0123456789abcdef';
const signed = (body) => `sha256=${crypto.createHmac('sha256', SECRET).update(body).digest('hex')}`;
async function deliver(sql, payload, { event = 'repository', secret = SECRET, header } = {}) {
  const rawBody = JSON.stringify(payload);
  return events.processGitHubEvent({
    rawBody, eventType: event, delivery: 'd-1', signatureHeader: header === undefined ? signed(rawBody) : header,
    env: { GITHUB_WEBHOOK_SECRET: secret }, sql, queueStore: { getQueueDepth: async () => 0, enqueueScan: async () => { throw new Error('a repository event must not enqueue'); } },
  });
}
const repoEvent = (action, fullName, extra = {}) => ({ action, repository: { full_name: fullName, private: action === 'privatized' }, ...extra });

describe('1. a signed repository event stops the public read at once', () => {
  it('control: a public repository is served', async () => {
    assert.equal(await served(world([row('acme/open', 'public')]), 'acme/open'), true);
  });

  it('privatized: served before, not served after, and byte-identical to a repository never scanned', async () => {
    const sql = world([row('acme/flip', 'public')]);
    assert.equal(await served(sql, 'acme/flip'), true);
    const res = await deliver(sql, repoEvent('privatized', 'acme/flip'));
    assert.equal(res.status, 200);
    assert.equal(sql.marks.length, 1);
    const lib = scoreLib(sql);
    assert.deepEqual(await lib.publicScoreFor('acme', 'flip', 'github.com'), lib.noPublicScore('acme', 'flip'));
    assert.deepEqual(await scoreLib(world([])).publicScoreFor('acme', 'flip', 'github.com'), lib.noPublicScore('acme', 'flip'));
  });

  it('publicized is unknown until the next signed scan, never public: no scan row is created and the mark stays', async () => {
    const sql = world([row('acme/was-private', 'private')]);
    assert.equal((await deliver(sql, repoEvent('publicized', 'acme/was-private'))).status, 200);
    assert.equal(sql.marks[0].reason, 'publicized-unknown');
    assert.equal(await served(sql, 'acme/was-private'), false);
  });

  it('a later signed public scan is newer than the mark and serves again; a later private one does not', async () => {
    const history = [row('acme/back', 'public')];
    const sql = world(history);
    await deliver(sql, repoEvent('privatized', 'acme/back'));
    assert.equal(await served(sql, 'acme/back'), false);
    history.push(row('acme/back', 'public', iso(3600e3)));
    assert.equal(await served(sql, 'acme/back'), true);
    history.push(row('acme/back', 'private', iso(7200e3)));
    assert.equal(await served(sql, 'acme/back'), false);
  });

  it('deleted marks the name; renamed marks the OLD name and the new; transferred marks the old owner', async () => {
    const sql = world([row('acme/gone', 'public'), row('acme/old-name', 'public'), row('oldowner/moved', 'public')]);
    await deliver(sql, repoEvent('deleted', 'acme/gone'));
    await deliver(sql, repoEvent('renamed', 'acme/new-name', { changes: { repository: { name: { from: 'old-name' } } } }));
    await deliver(sql, repoEvent('transferred', 'newowner/moved', { changes: { owner: { from: { user: { login: 'oldowner' } } } } }));
    for (const name of ['acme/gone', 'acme/old-name', 'oldowner/moved']) assert.equal(await served(sql, name), false, name);
    const hashes = sql.marks.map((m) => m.repo_hash);
    for (const name of ['acme/new-name', 'newowner/moved']) assert.ok(hashes.includes(hashOf(name)), name);
  });

  it('an organisation as the old owner is read too, and a junk old name is ignored', () => {
    const org = events.extractGitHubEvent('repository', 'd', repoEvent('transferred', 'n/r', { changes: { owner: { from: { organization: { login: 'oldorg' } } } } }));
    assert.deepEqual(org.payload.names.sort(), ['n/r', 'oldorg/r']);
    const junk = events.extractGitHubEvent('repository', 'd', repoEvent('renamed', 'n/r', { changes: { repository: { name: { from: '../x y' } } } }));
    assert.deepEqual(junk.payload.names, ['n/r']);
  });

  it('every other repository action changes nothing (204, no mark)', async () => {
    for (const action of ['created', 'edited', 'archived', 'unarchived', undefined]) {
      const sql = world([]);
      assert.equal((await deliver(sql, { ...(action ? { action } : {}), repository: { full_name: 'a/b' } })).status, 204, String(action));
      assert.equal(sql.marks.length, 0);
    }
  });

  it('fails closed: a bad signature, a missing secret and a missing header write no mark', async () => {
    const sql = world([row('acme/keep', 'public')]);
    const body = repoEvent('privatized', 'acme/keep');
    assert.equal((await deliver(sql, body, { header: 'sha256=' + 'f'.repeat(64) })).status, 401);
    assert.equal((await deliver(sql, body, { header: null })).status, 401);
    assert.equal((await deliver(sql, body, { secret: '' })).status, 503);
    assert.equal(sql.marks.length, 0);
  });

  it('a mark that cannot be written is a 500 (GitHub shows the failed delivery), never a 200', async () => {
    const sql = async () => { throw new Error('connection refused'); };
    const res = await deliver(sql, repoEvent('privatized', 'acme/x'));
    assert.equal(res.status, 500);
    ledger.at(VISIBILITY_SCHEMA_VERSION - 1);
    const behind = await deliver(world([]), repoEvent('privatized', 'acme/x'));
    assert.equal(behind.status, 500);
    assert.match(behind.body.error, /schema not checked/);
  });

  it('the stats stop counting a marked repository too', async () => {
    const sql = world([row('acme/open', 'public')]);
    await deliver(sql, repoEvent('privatized', 'acme/open'));
    await store.getPublicScanStats(sql);
    assert.ok(sql.queries.some((q) => q.includes('DISTINCT ON (repo_hash)') && q.includes('repo_visibility_marks')));
  });

  it('migration 0009 is additive, and the host-parity gap for Merjax is written down', () => {
    const m = fs.readFileSync(path.join(WEB, 'migrations/schema/0009_repo_visibility_marks.sql'), 'utf8');
    assert.match(m, /CREATE TABLE IF NOT EXISTS repo_visibility_marks/);
    assert.doesNotMatch(m.replace(/^--.*$/gm, ''), /DROP|DELETE|TRUNCATE/i);
    assert.match(m, /ALTER TABLE scan_history ADD COLUMN IF NOT EXISTS visibility_observed_at TIMESTAMPTZ/);
    assert.match(fs.readFileSync(path.join(WEB, 'app/lib/github-events.js'), 'utf8'), /TODO\(host-parity\)[\s\S]{0,400}push\.received/);
  });
});


describe('1b. a scan that finishes after the mark must not re-open the repository', () => {
  const T = (s) => new Date(NOW + s * 1000).toISOString();
  const mark = (sql, ownerRepo, at) => sql.marks.push({ repo_hash: hashOf(ownerRepo), reason: 'privatized', marked_at: at });

  it('the writer stores the enqueue time the host stated visibility at, and public without one is stored private', () => {
    const t = T(-60);
    assert.deepEqual(store.storedVisibilityAt('public', t), { visibility: 'public', observedAt: t });
    assert.deepEqual(store.storedVisibilityAt('public', new Date(t)), { visibility: 'public', observedAt: t });
    for (const bad of [undefined, null, 'not a date', NaN]) assert.equal(store.storedVisibilityAt('public', bad).visibility, 'private', String(bad));
    assert.equal(store.storedVisibilityAt('private', t).visibility, 'private');
    assert.equal(store.storedVisibilityAt('not checked', t).visibility, 'private');
  });

  it('red case: enqueued at T0 (public), privatized at T1, the scan finishes at T2 and inserts a public row: not served', async () => {
    const sql = world([row('acme/race', 'public', T(120), T(0))]); // scanned_at T2, observed (enqueue) T0
    mark(sql, 'acme/race', T(60)); // mark T1, between them
    assert.equal(await served(sql, 'acme/race'), false);
    assert.deepEqual(await scoreLib(sql).publicScoreFor('acme', 'race', 'github.com'), scoreLib(sql).noPublicScore('acme', 'race'));
    // the same row with no mark between is served (control)
    assert.equal(await served(world([row('acme/race', 'public', T(120), T(0))]), 'acme/race'), true);
  });

  it('control: a mark BEFORE the enqueue of a later signed-public scan serves it', async () => {
    const sql = world([row('acme/again', 'public', T(120), T(60))]);
    mark(sql, 'acme/again', T(0));
    assert.equal(await served(sql, 'acme/again'), true);
  });

  it('a same-instant tie fails closed', async () => {
    const sql = world([row('acme/tie', 'public', T(120), T(60))]);
    mark(sql, 'acme/tie', T(60));
    assert.equal(await served(sql, 'acme/tie'), false);
  });

  it('a row from before 0009 (no observed time) is judged by its scan time, as before', async () => {
    const sql = world([row('acme/old', 'public', T(0))]);
    mark(sql, 'acme/old', T(-30));
    assert.equal(await served(sql, 'acme/old'), true);
    mark(sql, 'acme/old', T(0));
    assert.equal(await served(sql, 'acme/old'), false);
  });

  it('a job shaped like the real claim return (columns read from the claim SQL) carries created_at, and the stored row serves', async () => {
    const queue = require(path.join(WEB, 'app/lib/scan-queue-store.js'));
    const worker = require(path.join(WEB, 'app/lib/scan-worker.js'));
    const enqueued = T(-90);
    let claimText = '';
    const claimSql = async (strings) => {
      claimText = strings.join('?');
      const list = claimText.match(/SELECT 'claimed' AS outcome,([\s\S]*?)FROM claimed c/)[1];
      const cols = list.split(',').map((c) => c.trim()).filter(Boolean).map((c) => (c.match(/ AS (\w+)$/) || c.match(/^c\.(\w+)$/) || [])[1]).filter(Boolean);
      const row = { outcome: 'claimed' };
      for (const c of cols) row[c] = c === 'created_at' ? enqueued : c === 'metadata' ? { repoVisibility: 'public' } : c === 'id' ? 1 : c === 'attempts' ? 1 : 'x';
      return [row];
    };
    const job = await queue.claimNextJob(claimSql, { concurrency: 1 });
    assert.ok(job, 'claimNextJob returned a job');
    assert.match(claimText, /q\.metadata, q\.created_at/);
    assert.equal(job.created_at, enqueued);
    assert.equal(worker.jobRepoVisibility(job), 'public');
    const observed = worker.jobVisibilityObservedAt(job);
    assert.equal(observed, enqueued);
    const seen = [];
    const writeSql = async (strings, ...values) => { seen.push(values); return [{ id: 1 }]; };
    await store.saveScanResult({ sql: writeSql, repoUrl: 'https://github.com/acme/q', tier: 'quick', totalIssues: 0, totalModules: 1, visibility: worker.jobRepoVisibility(job), visibilityObservedAt: observed });
    assert.deepEqual(seen[0].slice(-2), ['public', enqueued]);
    assert.equal(await served(world([row('acme/q', 'public', T(0), enqueued)]), 'acme/q'), true);
  });

  it('a job whose created_at is missing stores private (fail closed), so the omission can never read as public', () => {
    const worker = require(path.join(WEB, 'app/lib/scan-worker.js'));
    const job = { metadata: { repoVisibility: 'public' } };
    assert.equal(worker.jobVisibilityObservedAt(job), null);
    assert.equal(store.storedVisibilityAt(worker.jobRepoVisibility(job), worker.jobVisibilityObservedAt(job)).visibility, 'private');
  });

  it('the signed payload\'s own time is used when EARLIER than the enqueue time, never when later', () => {
    const worker = require(path.join(WEB, 'app/lib/scan-worker.js'));
    const created = T(0);
    const meta = (t) => ({ created_at: created, metadata: { repoVisibility: 'public', repoVisibilityObservedAt: t } });
    assert.equal(worker.jobVisibilityObservedAt(meta(T(-30))), T(-30));
    assert.equal(worker.jobVisibilityObservedAt(meta(T(30))), created);
    assert.equal(worker.jobVisibilityObservedAt(meta('junk')), created);
    const push = events.extractGitHubEvent('push', 'd', { after: 'a'.repeat(40), ref: 'refs/heads/m', repository: { full_name: 'a/b', private: false, pushed_at: 1700000000 } });
    assert.equal(push.payload.visibilityObservedAt, new Date(1700000000000).toISOString());
    const pr = events.extractGitHubEvent('pull_request', 'd', { action: 'opened', repository: { full_name: 'a/b', private: false }, pull_request: { number: 1, updated_at: '2026-11-22T00:00:00Z', head: { sha: 'a'.repeat(40), ref: 'x' } } });
    assert.equal(pr.payload.visibilityObservedAt, '2026-11-22T00:00:00.000Z');
    assert.equal(events.extractGitHubEvent('push', 'd', { after: 'a'.repeat(40), ref: 'r', repository: { full_name: 'a/b', private: false } }).payload.visibilityObservedAt, null);
  });

  it('an absurd pushed_at is unknown (the route answers normally), a real one beside it still counts', () => {
    const push = (pushed_at) => events.extractGitHubEvent('push', 'd', { after: 'a'.repeat(40), ref: 'refs/heads/m', repository: { full_name: 'a/b', private: false, pushed_at } });
    for (const absurd of [1e13, 1e16, 8.64e15, Number.MAX_VALUE]) {
      let r;
      assert.doesNotThrow(() => { r = push(absurd); }, `pushed_at ${absurd}`);
      assert.equal(r.kind, 'enqueue');
      assert.equal(r.payload.visibilityObservedAt, null);
    }
    assert.equal(push(1700000000).payload.visibilityObservedAt, new Date(1700000000000).toISOString()); // control
  });

  it('one definition of the read clause: the three public reads carry byte-identical visibility and mark conditions', () => {
    const src = fs.readFileSync(path.join(WEB, 'app/lib/scan-history-store.js'), 'utf8');
    const clauses = src.match(/NOT EXISTS \(SELECT 1 FROM repo_visibility_marks m WHERE m\.repo_hash = latest\.repo_hash AND m\.marked_at >= latest\.observed_at\)/g) || [];
    assert.equal(clauses.length, 3);
    assert.equal((src.match(/COALESCE\(visibility_observed_at, scanned_at\) AS observed_at/g) || []).length, 3);
    assert.equal((src.match(/marked_at >= /g) || []).length, 3, 'no read compares a mark to anything but latest.observed_at');
  });

  it('the SQL compares marks to the observed time, not the scan time', async () => {
    const sql = world([row('acme/open', 'public', T(0), T(-5))]);
    await served(sql, 'acme/open');
    assert.ok(sql.queries.some((q) => /m\.marked_at >= latest\.observed_at/.test(q) && /COALESCE\(visibility_observed_at, scanned_at\)/.test(q)));
  });
});

// ── 2. /api/fixes ────────────────────────────────────────────────────────────

describe('2. GET /api/fixes is public-only and names nothing', () => {
  const nextServer = { NextResponse: class NextResponse {
    constructor(body, init) { this.body = body; this.status = (init && init.status) || 200; }
    static json(body, init) { return new NextResponse(JSON.stringify(body), init); }
  } };
  const fixRow = (repo_name, id) => ({ id, created_at: '2026-11-20T00:00:00Z', repo_name, pr_url: `https://github.com/${repo_name}/pull/9`, tier: 'full', errors_fixed: 1, warnings_fixed: 2, modules_fired: ['lint'], message: 'customer free text' });
  function fixesRoute(fixes, history) {
    const inner = world(history);
    const sql = async (strings, ...values) => {
      const text = strings.join('?');
      if (text.includes('SELECT DISTINCT repo_name')) return [...new Set(fixes.map((f) => f.repo_name))].map((repo_name) => ({ repo_name }));
      if (text.includes('DISTINCT ON (repo_hash)')) {
        const want = new Set(values[0]);
        const newest = new Map();
        for (const r of [...history].sort((a, b) => (a.scannedAt < b.scannedAt ? 1 : -1))) if (want.has(r.repo_hash) && !newest.has(r.repo_hash)) newest.set(r.repo_hash, r);
        return [...newest.values()].filter((r) => r.visibility === 'public').map((r) => ({ repo_hash: r.repo_hash }));
      }
      const mine = fixes.filter((f) => values[0].includes(f.repo_name));
      if (text.includes('COUNT(DISTINCT')) return [{ total_fixes: mine.length, total_errors_fixed: mine.length, total_warnings_fixed: 2 * mine.length, unique_repos: new Set(mine.map((f) => f.repo_name)).size }];
      if (text.includes('COUNT(*)')) return [{ total: mine.length }];
      if (text.includes('FROM fixes_log')) return mine.map((f) => ({ ...f }));
      return inner(strings, ...values);
    };
    return loadTsRoute('app/api/fixes/route.ts', { 'next/server': nextServer, '@/app/lib/db': { getDb: () => sql } });
  }
  const get = (route, qs = '') => route.GET({ url: `http://t.test/api/fixes${qs}` });
  const fixes = [fixRow('acme/open', 1), fixRow('acme/priv', 2), fixRow('acme/never', 3)];
  const history = [row('acme/open', 'public'), row('acme/priv', 'private')];

  it('control: the public repository\'s fix is listed', async () => {
    const body = JSON.parse((await get(fixesRoute(fixes, history))).body);
    assert.equal(body.ok, true);
    assert.deepEqual(body.fixes.map((f) => f.id), [1]);
    assert.equal(body.fixes[0].tier, 'full');
  });

  it('private and never-scanned repositories are absent, from the list and from the stats', async () => {
    const route = fixesRoute(fixes, history);
    assert.equal(JSON.parse((await get(route)).body).pagination.total, 1);
    assert.equal(JSON.parse((await get(route, '?stats=1')).body).stats.total_fixes, 1);
    assert.equal(JSON.parse((await get(fixesRoute(fixes, []))).body).fixes.length, 0);
  });

  it('no row carries a name, a hash of one, a PR link or the free-text message', async () => {
    const text = (await get(fixesRoute(fixes, history))).body;
    assert.doesNotMatch(text, /acme|private repo|pull\/9|customer free text|repo_name|pr_url|message/);
    const hash6 = crypto.createHash('sha256').update('acme/open').digest('hex').slice(0, 6);
    assert.ok(!text.includes(hash6));
  });
});

// ── 3. the public status time ────────────────────────────────────────────────

describe('3. the public status activity time is rounded to the hour', () => {
  const collect = fs.readFileSync(path.join(WEB, 'app/lib/public-status-collect.ts'), 'utf8');
  const { summarisePublicStatus, QUEUE_STALE_SECONDS } = require(path.join(WEB, 'app/lib/public-status.js'));
  const NOWT = Date.parse('2026-09-16T10:00:00Z');
  const base = (worker, queue) => ({
    now: NOWT, build: { version: '1.0.0', commit: 'e101d517abcdef0123456789abcdef0123456789', builtAt: '2026-09-15T01:00:00Z' },
    readiness: { ready: true, missing_required: [], missing_important: [], invalid_placeholders: [], stripe: { mode: 'live' } },
    queue, worker, webhooks: { configured: true, lastDeliveryAt: '2026-09-16T09:00:00Z' }, mcp: { reachable: true, status: 405 }, payments: { mode: 'live', webhookConfigured: true, production: true },
  });
  const backlog = { queued: 3, running: 1, done: 10, dead: 0, oldest_queued_age_s: 1200 };
  const worker = (r) => r.components.find((c) => c.name === 'Scan worker');

  it('both times are truncated to the hour in the query itself', () => {
    assert.match(collect, /date_trunc\('hour', MAX\(GREATEST\(started_at, completed_at\)\)\)/);
    assert.match(collect, /date_trunc\('hour', MAX\(created_at\) FILTER \(WHERE host = 'github'\)\)/);
    assert.doesNotMatch(collect, /MAX\(GREATEST\(started_at, completed_at\)\)::text/);
  });

  it('control: a draining backlog is "degraded", not "down", from the flag even though the published time is an hour old', () => {
    const s = summarisePublicStatus(base({ lastActivityAt: '2026-09-16T09:00:00Z', activeWithinCeiling: true }, backlog));
    assert.equal(worker(s).state, 'degraded');
    assert.match(worker(s).detail, /draining/);
  });

  it('a stalled worker is still "down": an hour-old time with no recent-activity flag proves nothing', () => {
    for (const w of [{ lastActivityAt: '2026-09-16T09:00:00Z', activeWithinCeiling: false }, { lastActivityAt: '2026-09-16T09:00:00Z' }]) {
      assert.equal(worker(summarisePublicStatus(base(w, backlog))).state, 'down');
    }
    assert.ok(QUEUE_STALE_SECONDS > 0);
  });
});

// ── 4. the limiter's trust of X-Forwarded-For ────────────────────────────────

describe('4. X-Forwarded-For is believed only from a loopback or declared proxy', () => {
  const ip = require(path.join(ROOT, 'lib/client-ip.js'));
  const SPOOF = '1.2.3.4';
  const withXff = (xff) => ({ headers: new Headers({ 'x-forwarded-for': xff }) });
  beforeEach(() => ip._resetForTests());

  it('control: behind Caddy on loopback the forwarded address is the client', () => {
    assert.equal(ip.clientIp(withXff('203.0.113.7'), { env: {}, remoteAddress: '127.0.0.1' }), '203.0.113.7');
    assert.equal(ip.clientIp(withXff('203.0.113.7'), { env: {}, remoteAddress: '::1' }), '203.0.113.7');
    assert.equal(ip.clientIp(withXff('203.0.113.7'), { env: {}, remoteAddress: '::ffff:127.0.0.1' }), '203.0.113.7');
  });

  it('a client reaching node directly cannot choose its key: the socket address is used, however many values it rotates', () => {
    const keys = new Set();
    for (let i = 0; i < 20; i += 1) keys.add(ip.clientKey(withXff(`198.51.100.${i}`), { env: {}, remoteAddress: '203.0.113.9' }));
    assert.deepEqual([...keys], ['203.0.113.9']);
    assert.equal(ip.clientIp({ headers: { 'x-forwarded-for': SPOOF }, socket: { remoteAddress: '203.0.113.9' } }, { env: {} }), '203.0.113.9');
  });

  it('a declared hop count or CIDR list is not second-guessed (the documented settings still work)', () => {
    assert.equal(ip.clientIp(withXff('9.9.9.9, 203.0.113.7'), { env: { GATETEST_TRUSTED_PROXY_HOPS: '1' }, remoteAddress: '203.0.113.9' }), '203.0.113.7');
    assert.equal(ip.clientIp(withXff('9.9.9.9, 203.0.113.7'), { env: { GATETEST_TRUSTED_PROXY_HOPS: '2' }, remoteAddress: '203.0.113.9' }), '9.9.9.9');
    assert.equal(ip.clientIp(withXff('203.0.113.7, 10.0.0.5'), { env: { GATETEST_TRUSTED_PROXY_CIDRS: '10.0.0.0/8' }, remoteAddress: '10.0.0.5' }), '203.0.113.7');
  });

  it('a malformed setting is not a declaration: the safe default applies', () => {
    const origWarn = console.warn; console.warn = () => {};
    try {
      assert.equal(ip.clientIp(withXff(SPOOF), { env: { GATETEST_TRUSTED_PROXY_HOPS: 'abc' }, remoteAddress: '203.0.113.9' }), '203.0.113.9');
    } finally { console.warn = origWarn; }
  });

  it('a request with no socket (a Next route handler) keeps the header behaviour: the bind address is its control', () => {
    assert.equal(ip.clientIp(withXff('203.0.113.7'), { env: {} }), '203.0.113.7');
  });

  it('the unused eslint-disable at the warn call is gone', () => {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'lib/client-ip.js'), 'utf8'), /eslint-disable-next-line no-console/);
  });
});

// ── 5. score pages ───────────────────────────────────────────────────────────

describe('5. score pages', () => {
  const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
  const Module = require('node:module');
  const file = path.join(WEB, 'app/score/[owner]/[repo]/page.tsx');
  function loadPage(sql) {
    const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React, esModuleInterop: true }, fileName: file,
    });
    const lib = scoreLib(sql);
    const mocks = {
      react: { cache: (fn) => fn, createElement: (type, props, ...children) => ({ type: typeof type === 'string' ? type : 'C', props: props || {}, children }) },
      'next/link': { default: 'a' },
      '../../parse-repo': require(path.join(WEB, 'app', 'score', 'parse-repo.js')),
      '@/app/lib/product-catalog.ts': require(path.join(WEB, 'app', 'lib', 'product-catalog.ts')),
      '@/app/lib/gluecron-door': { GLUECRON_DOOR_PATH: '/connect/merjax' },
      'next/navigation': { notFound: () => { const e = new Error('NEXT_HTTP_ERROR_FALLBACK;404'); e.digest = 'NEXT_HTTP_ERROR_FALLBACK;404'; throw e; } },
      '@/app/lib/site-url': { SITE_URL: 'https://t.test', siteUrl: (p = '') => `https://t.test${p}`, badgeUrl: (p = '') => `https://t.test${p}` },
      '@/app/lib/public-score': lib,
      '@/app/lib/scan-history-store': store,
      '../../../components/site/PageHero': { default: 'PageHero' },
    };
    const m = new Module(file, module);
    m.filename = file; m.paths = Module._nodeModulePaths(path.dirname(file));
    m.require = (id) => { if (id in mocks) return mocks[id]; throw new Error(`unmocked ${id}`); };
    m._compile(`const React = require('react');\n${outputText}`, file);
    return m.exports.default;
  }
  const render = (Page, owner, repo, host) => Page({ params: Promise.resolve({ owner, repo }), searchParams: Promise.resolve(host ? { host } : {}) });
  const flat = (node) => JSON.stringify(node);

  it('control: a public repository renders its score; a well-formed never-scanned or private one renders the same "no scans" page', async () => {
    const pub = flat(await render(loadPage(world([row('acme/open', 'public')])), 'acme', 'open'));
    assert.match(pub, /Improve this score/);
    const none = flat(await render(loadPage(world([])), 'acme', 'secret'));
    const priv = flat(await render(loadPage(world([row('acme/secret', 'private')])), 'acme', 'secret'));
    assert.equal(priv, none);
    assert.match(none, /No scans found/);
  });

  const BAD = [['%E2%80%A8%3Cscript%3E', 'x'], ['a b', 'x'], ['acme', '<img src=x>'], ['..', 'x'], ['acme', '.'], ['a'.repeat(101), 'x'], ['acme', 'x'.repeat(101)], ['acme', 'r%2Fs'], ['', 'x']];

  it('a malformed owner or repo is a real 404 (notFound), never a page that prints it, and nothing is looked up', async () => {
    const sql = world([row('acme/open', 'public')]);
    const Page = loadPage(sql);
    for (const [o, r] of BAD) {
      await assert.rejects(render(Page, o, r), (e) => e.digest === 'NEXT_HTTP_ERROR_FALLBACK;404', `${o} / ${r}`);
    }
    assert.equal(sql.queries.length, 0, 'a refused name never reaches the database');
  });

  it('the 404 content is fixed text and the segment metadata never carries the input', async () => {
    const nf = fs.readFileSync(path.join(WEB, 'app/score/[owner]/[repo]/not-found.tsx'), 'utf8');
    assert.match(nf, /Not a repository address/);
    assert.doesNotMatch(nf, /params|\{owner\}|\{repo\}/, 'not-found takes no input');
    const lsrc = fs.readFileSync(path.join(WEB, 'app/score/[owner]/[repo]/layout.tsx'), 'utf8');
    const { outputText } = ts.transpileModule(lsrc, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } });
    const lf = path.join(WEB, 'app/score/[owner]/[repo]/layout.tsx');
    const m = new Module(lf, module);
    m.filename = lf; m.paths = Module._nodeModulePaths(path.dirname(lf));
    const mocks = { '@/app/lib/site-url': { siteUrl: (p = '') => `https://t.test${p}` }, '../../parse-repo': require(path.join(WEB, 'app/score/parse-repo.js')) };
    m.require = (id) => { if (id in mocks) return mocks[id]; throw new Error(`unmocked ${id}`); };
    m._compile(outputText, lf);
    for (const [o, r] of BAD.filter(([o2, r2]) => o2 !== '' && r2 !== '')) {
      const md = await m.exports.generateMetadata({ params: Promise.resolve({ owner: o, repo: r }) });
      const wire = JSON.stringify(md);
      for (const v of [o, r]) if (v.length > 2) assert.ok(!wire.includes(v), `metadata echoes ${v}`);
      assert.equal(md.robots.index, false);
    }
    const ok = JSON.stringify(await m.exports.generateMetadata({ params: Promise.resolve({ owner: 'acme', repo: 'open' }) }));
    assert.match(ok, /acme\/open/, 'control: a valid name still gets its own title');
  });

  it('long valid names wrap instead of scrolling the page sideways (320 to 2560)', () => {
    const src = fs.readFileSync(file, 'utf8');
    assert.match(src, /\[overflow-wrap:anywhere\][\s\S]{0,200}\{owner\}/);
    assert.match(src, /mb-8 \[overflow-wrap:anywhere\]">\s*There is no public score/);
  });

  it('the README snippet and badge carry the host asked for, and the snippet\'s links agree with the page', async () => {
    const hist = [{ ...row('acme/open', 'public'), repo_hash: hashOf('acme/open', 'gluecron.com') }];
    const lib = scoreLib(world(hist));
    const merjax = await lib.publicScoreFor('acme', 'open', 'merjax.com');
    assert.equal(typeof merjax.score, 'number');
    assert.match(merjax.badge, /&host=merjax\.com&format=badge$/);
    assert.match(merjax.readme, /host=merjax\.com&format=badge\)\]\(https:\/\/[^)]*\/score\/acme\/open\?ref=[a-z-]+&host=merjax\.com\)$/);
    const gh = await scoreLib(world([row('acme/open', 'public')])).publicScoreFor('acme', 'open', 'github.com');
    assert.doesNotMatch(gh.badge + gh.readme, /host=/);
  });
});

// ── 6. badge routes ──────────────────────────────────────────────────────────

describe('6. badge routes serve github.com repositories only, and say why', () => {
  it('the gate is called without a host (github.com) and the host-parity reason is recorded in both routes', () => {
    for (const f of ['app/badge/[owner]/[repo]/route.ts', 'app/api/badge/[repo]/route.ts']) {
      const src = fs.readFileSync(path.join(WEB, f), 'utf8');
      assert.match(src, /TODO\(host-parity\)[\s\S]{0,500}Merjax push scan records no visibility/, f);
      assert.doesNotMatch(src, /isPublicRepo\(sql, [^)]*,[^)]*,/, `${f} must not pass a host until Merjax states visibility`);
    }
  });

  it('control: a Merjax-only public row opens no github.com gate (host parity is not faked)', async () => {
    const hist = [{ ...row('acme/open', 'public'), repo_hash: hashOf('acme/open', 'gluecron.com') }];
    assert.equal(await store.isPublicRepo(world(hist), 'acme', 'open'), false);
    assert.equal(await store.isPublicRepo(world(hist), 'acme', 'open', 'gluecron.com'), true);
  });
});
