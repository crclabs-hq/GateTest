'use strict';

// /api/scan/fleet and /api/scan/fix/stream: security fixes (2026-10-31).
// The real route handlers run (tests/helpers/load-ts-route.js) with an injected
// fetch, env and limiter store. No network.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsRoute } = require('./helpers/load-ts-route');
const ledger = require('./helpers/schema-ledger');

const FLEET = 'app/api/scan/fleet/route.ts';
const STREAM = 'app/api/scan/fix/stream/route.ts';
const realDb = require('../website/app/lib/db-rate-limit');

const nextServer = {
  NextResponse: { json: (body, init) => new Response(JSON.stringify(body), { status: (init && init.status) || 200, headers: { 'content-type': 'application/json', ...((init && init.headers) || {}) } }) },
};

/** A Neon-shaped sql tag whose counter returns 1, 2, 3 ... or throws. */
function store(mode) {
  let n = 0;
  return () => {
    if (mode === 'down') throw new Error('store down');
    return async (strings) => (/INSERT/.test(strings.join('')) ? [{ hits: ++n }] : []);
  };
}

function load(rel, { admin = true, sqlMode = 'ok' } = {}) {
  const mocks = {
    'next/server': nextServer,
    '@/app/lib/site-url': { SITE_URL: 'https://site.test' },
    '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => admin },
    '@/app/lib/db-rate-limit': { dbLimiter: (o) => realDb.dbLimiter({ ...o, getSql: store(sqlMode) }) },
    '@/app/lib/db': { getDb: () => { throw new Error('DATABASE_URL is not set'); } },
    '@/app/lib/control/stores/estate': { recordRun: async () => ({}), upsertFindings: async () => ({}), findingKey: (...p) => p.join('|') },
    '@/app/lib/progress-emitter': { createEmitter: () => ({ emit() {}, end: async () => {}, response: new Response('stream') }) },
  };
  return loadTsRoute(rel, mocks);
}

function req(body, headers = {}) {
  const h = new Headers({ 'x-forwarded-for': '203.0.113.9', ...headers });
  return { headers: h, url: 'https://site.test/api/x', json: async () => body, text: async () => JSON.stringify(body) };
}

const REPO = { name: 'a', full_name: 'o/a', html_url: 'https://github.com/o/a', archived: false, fork: false };
let calls; let realFetch; let inner;
beforeEach(() => {
  ledger.at(1); // ADR-003: the limiter asks the migration ledger before it counts
  calls = [];
  realFetch = global.fetch;
  inner = () => new Response(JSON.stringify({ modules: [{ issues: 2, status: 'failed' }], totalIssues: 2 }), { status: 200 });
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith('https://api.github.com/')) return new Response(JSON.stringify([REPO]), { status: 200 });
    return inner();
  };
  process.env.GITHUB_TOKEN = 'server-token-do-not-lend';
  process.env.NEXT_PUBLIC_BASE_URL = 'https://site.test'; // a configured deployment: self-calls know their own origin
});
afterEach(() => { ledger.reset(); global.fetch = realFetch; delete process.env.GITHUB_TOKEN; delete process.env.NEXT_PUBLIC_BASE_URL; });

describe('/api/scan/fleet: org validation', () => {
  it('rejects a path-shaped org with 400 and makes no GitHub request', async () => {
    // Each org gets a fresh route (fresh limiter) so the limiter cannot be what refuses it.
    for (const org of ['x/../../repos/a/b', 'a?b', 'a b', '-lead', 'trail-', 'a'.repeat(40), '%2e%2e']) {
      const { POST } = load(FLEET);
      const res = await POST(req({ org }));
      assert.equal(res.status, 400, org);
      assert.deepEqual(await res.json(), { error: 'Invalid org name' });
    }
    assert.equal(calls.length, 0);
  });
  it('control: a valid org makes exactly one GitHub request, to the users endpoint', async () => {
    const { POST } = load(FLEET);
    const res = await POST(req({ org: 'Some-Org1' }));
    assert.equal(res.status, 200);
    const gh = calls.filter((c) => c.url.startsWith('https://api.github.com/'));
    assert.equal(gh.length, 1);
    assert.equal(gh[0].url, 'https://api.github.com/users/Some-Org1/repos?per_page=100&sort=updated');
  });
});

describe('/api/scan/fleet: the server token is never lent to an anonymous caller', () => {
  it('anonymous: refused 403, nothing is requested', async () => {
    const { POST } = load(FLEET, { admin: false });
    const res = await POST(req({ org: 'octo' }));
    assert.equal(res.status, 403);
    assert.equal(calls.length, 0);
  });
  it('control: an admin call uses the operator token', async () => {
    const { POST } = load(FLEET, { admin: true });
    await POST(req({ org: 'octo' }));
    assert.equal(calls[0].init.headers.Authorization, 'Bearer server-token-do-not-lend');
  });
});

describe('/api/scan/fleet: a refused scan is not checked, never A+', () => {
  it('inner 402 reads not_checked with a fixed reason and no score or grade', async () => {
    inner = () => new Response(JSON.stringify({ error: 'secret detail from inner' }), { status: 402 });
    const { POST } = load(FLEET);
    const out = await (await POST(req({ org: 'octo' }))).json();
    const r = out.repos[0];
    assert.equal(r.status, 'not_checked');
    assert.equal(r.error, 'payment required');
    assert.equal(r.score, null);
    assert.equal(r.grade, '?');
    assert.equal(out.reposScanned, 0);
    assert.equal(out.reposNotChecked, 1);
    assert.equal(out.averageScore, null);
    assert.equal(out.averageGrade, '?');
    assert.doesNotMatch(JSON.stringify(out), /secret detail/);
  });
  it('inner 200 without a modules array is not checked either', async () => {
    inner = () => new Response(JSON.stringify({}), { status: 200 });
    const { POST } = load(FLEET);
    const out = await (await POST(req({ org: 'octo' }))).json();
    assert.equal(out.repos[0].status, 'not_checked');
    assert.equal(out.repos[0].score, null);
  });
  it('control: an inner 200 with real results is graded as before and counted', async () => {
    const { POST } = load(FLEET);
    const out = await (await POST(req({ org: 'octo' }))).json();
    assert.equal(out.repos[0].status, 'scanned');
    assert.equal(out.repos[0].score, 94);
    assert.equal(out.repos[0].grade, 'A');
    assert.equal(out.reposScanned, 1);
    assert.equal(out.reposNotChecked, 0);
    assert.equal(out.averageScore, 94);
  });
  it('a thrown inner fetch echoes no error text', async () => {
    inner = () => { throw new Error('boom internal host 10.0.0.1'); };
    const { POST } = load(FLEET);
    const out = await (await POST(req({ org: 'octo' }))).json();
    assert.equal(out.repos[0].error, 'scan failed');
    assert.doesNotMatch(JSON.stringify(out), /10\.0\.0\.1/);
  });
  it('a GitHub failure echoes no GitHub text', async () => {
    global.fetch = async () => new Response('rate limit exceeded for token ghp_x', { status: 403 });
    const { POST } = load(FLEET);
    const res = await POST(req({ org: 'octo' }));
    assert.equal(res.status, 502);
    assert.doesNotMatch(await res.text(), /ghp_x|rate limit/);
  });
});

describe('limiters refuse when exceeded and fail closed', () => {
  it('fleet: the 4th request in a window gets 429; control: the first three pass', async () => {
    const { POST } = load(FLEET);
    for (let i = 0; i < 3; i++) assert.equal((await POST(req({ org: '!' }))).status, 400);
    assert.equal((await POST(req({ org: '!' }))).status, 429);
  });
  it('fleet: an unreadable store denies with 503', async () => {
    const { POST } = load(FLEET, { sqlMode: 'down' });
    const res = await POST(req({ org: 'octo' }));
    assert.equal(res.status, 503);
    assert.equal(calls.length, 0);
  });
  it('stream: the 4th anonymous request gets 429; control: the first three reach the stream', async () => {
    const { POST } = load(STREAM, { admin: false });
    for (let i = 0; i < 3; i++) assert.equal((await POST(req({ a: 1 }))).status, 200);
    assert.equal((await POST(req({ a: 1 }))).status, 429);
  });
  it('stream: an unreadable store denies with 503 before any inner fetch', async () => {
    const { POST } = load(STREAM, { admin: false, sqlMode: 'down' });
    const res = await POST(req({ a: 1 }));
    assert.equal(res.status, 503);
    assert.equal(calls.length, 0);
  });
  it('both routes declare failMode "closed" (source pin)', () => {
    for (const [rel, ns] of [[FLEET, 'scan-fleet'], [STREAM, 'scan-fix-stream']]) {
      const src = fs.readFileSync(path.join(__dirname, '..', 'website', rel), 'utf8');
      assert.match(src, new RegExp(`dbLimiter\\(\\{ namespace: "${ns}", preset: "\\w+", failMode: "closed" \\}\\)`));
    }
  });
});
