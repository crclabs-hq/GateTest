'use strict';

/**
 * Every entry point of a customer's paid run enters the REAL "no server credential" scope
 * (gluecron-client.ts withoutServerCredential), proven end to end with the real client:
 *   (a) the webhook's paid scan job (scan-executor runScanJob / runScan),
 *   (b) the scan route for a customer session,
 *   (c) the fix route for a customer.
 * The operator's git-host token is set in the environment and a loopback stand-in plays the git
 * host (it answers ANY repository, as a host the operator can read would). Each entry point must
 * leave that host with zero requests (so none carries Authorization) and return no file content.
 * CONTROL: the admin scan route, which is unscoped by design, DOES reach the host with the
 * server token: so the harness can see a leak, and removing the scope from any one entry
 * point turns its test red (shown in the PR report, one mutation at a time).
 * Network: Stripe is a patched https.request (any other https host is blocked and recorded),
 * GitHub is a stubbed global fetch, the database is an in-memory model of the claim statements.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const { loadRoute, installTsRequire } = require('./helpers/route-harness');
const ledger = require('./helpers/schema-ledger');

const ROOT = path.resolve(__dirname, '..');
const SERVER_TOKEN = 'glc_SERVER_OPERATOR_TOKEN_MUST_NOT_LEAVE';
const PAT = `ghp_${'p'.repeat(36)}`;
const REPO = 'https://github.com/acme/widgets';
const LEAK = 'operator-only file';

let server; let hostSeen; let ghSeen; let blocked; let stripe; let claims; let state; let engineCalls; let restore;

function claimsSql() {
  return async (strings, ...v) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    // The stored scan the paid fix is bound to (paid-fix-worklist.js): the one finding the request names.
    if (text.startsWith('SELECT repo_url, status, results FROM scans')) {
      return [{ repo_url: REPO, status: 'completed', results: [{ name: 'm', status: 'failed', findings: [{ rule: 'r', severity: 'error', message: 'x', file: 'README.md', line: null }] }] }];
    }
    if (text.startsWith('INSERT INTO paid_session_claims')) {
      const [sid, kind, target, tier, max] = v; const k = `${sid}|${kind}`; const row = claims.get(k);
      if (!row) { claims.set(k, { status: 'running', attempts: 1, target_key: target, tier, claimed_at: Date.now() }); return [{ attempts: 1 }]; }
      if (row.target_key === target && row.attempts < max && row.status === 'failed') { Object.assign(row, { status: 'running', attempts: row.attempts + 1 }); return [{ attempts: row.attempts }]; }
      return [];
    }
    if (text.startsWith('SELECT status, attempts, target_key')) { const r = claims.get(`${v[1]}|${v[2]}`); return r ? [{ ...r, stale: false }] : []; }
    const open = (r) => r && (r.status === 'running' || r.status === 'delivering');
    if (text.includes("SET status = 'done'")) { const r = claims.get(`${v[1]}|${v[2]}`); if (open(r)) { r.status = 'done'; return [{ ok: 1 }]; } return []; }
    if (text.includes("SET status = 'failed'")) { const r = claims.get(`${v[1]}|${v[2]}`); if (open(r)) { r.status = 'failed'; r.attempts = Math.max(r.attempts - v[0], 0); return [{ ok: 1 }]; } return []; }
    if (text.includes("SET status = 'delivering'")) { const r = claims.get(`${v[0]}|${v[1]}`); if (r && r.status === 'running') { r.status = 'delivering'; return [{ ok: 1 }]; } return []; }
    return [];
  };
}

function patchHttps() {
  const real = https.request;
  https.request = (opts, cb) => {
    const req = new EventEmitter(); let body = '';
    req.write = (c) => { body += c; }; req.setTimeout = () => req; req.destroy = () => {};
    req.end = () => {
      if (opts.hostname !== 'api.stripe.com') { blocked.push(opts.hostname); req.emit('error', new Error('blocked offline')); return; }
      const m = /^\/v1\/(checkout\/sessions|payment_intents)\/([^/?]+)$/.exec(opts.path) || [];
      const store = m[1] === 'checkout/sessions' ? stripe.sessions : stripe.pis;
      if (opts.method === 'POST') for (const [k, val] of new URLSearchParams(body)) { const mm = /^metadata\[(.+)\]$/.exec(k); if (mm && store[m[2]]) store[m[2]].metadata[mm[1]] = val; }
      const res = new EventEmitter(); res.statusCode = 200; // a real reply carries a status; the shared lookup reads it
      setImmediate(() => { cb(res); res.emit('data', Buffer.from(JSON.stringify(store[m[2]] ? { id: m[2], ...store[m[2]] } : {}))); res.emit('end'); });
    };
    return req;
  };
  return () => { https.request = real; };
}

function installDoubles(realFetch) {
  global.fetch = async (u, o = {}) => {
    const url = String(u);
    if (url.startsWith('http://127.0.0.1')) return realFetch(u, o);
    const auth = (o.headers && (o.headers.Authorization || o.headers.authorization)) || null;
    ghSeen.push({ url, auth });
    if (url === 'https://api.github.com/repos/acme/widgets') return new Response('{}', { status: 200 }); // the customer PAT probe
    return new Response('{}', { status: 404 });
  };
  const realLoad = Module._load;
  Module._load = function load(request, ...rest) {
    if (/(^|\/)db$/.test(request)) return { getDb: () => claimsSql() };
    if (/admin-auth-origin$/.test(request)) return { isAdminRequestSameOriginAsync: async () => state.admin };
    if (/db-rate-limit$/.test(request)) return { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) };
    if (/scan-engine-dispatch$/.test(request)) {
      return { ...realLoad.call(this, request, ...rest), runEngineForTier: async (a) => { engineCalls.push(a); return { modules: [], totalIssues: 0, engineUsed: 'cli', engineMeta: null }; }, CLI_ENGINE_TIERS: new Set(['quick', 'full']) };
    }
    return realLoad.call(this, request, ...rest);
  };
  return () => { Module._load = realLoad; global.fetch = realFetch; };
}

beforeEach(async () => {
  installTsRequire();
  hostSeen = []; ghSeen = []; blocked = []; engineCalls = []; claims = new Map(); state = { admin: false };
  stripe = { sessions: { cs_1: { id: 'cs_1', payment_intent: 'pi_1', customer_email: 'b@example.com', metadata: { tier: 'scan_fix', repo_url: REPO } } }, pis: { pi_1: { id: 'pi_1', status: 'succeeded', metadata: { tier: 'scan_fix', repo_url: REPO } } } };
  server = http.createServer((q, r) => {
    hostSeen.push({ url: q.url, auth: q.headers.authorization || null });
    r.setHeader('content-type', 'application/json');
    r.end(/tree/.test(q.url) ? JSON.stringify({ tree: [{ path: 'README.md', type: 'blob' }] }) : JSON.stringify({ content: Buffer.from(LEAK).toString('base64'), encoding: 'base64', default_branch: 'main' }));
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  process.env.GLUECRON_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.GLUECRON_API_TOKEN = SERVER_TOKEN;
  process.env.STRIPE_SECRET_KEY = 'sk_test_fake_never_sent';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-fake-never-sent';
  delete process.env.GITHUB_TOKEN; delete process.env.GATETEST_GITHUB_TOKEN; process.env.DATABASE_URL = 'postgres://stub.invalid/none';
  ledger.at(3);
  const unhttps = patchHttps(); const undo = installDoubles(global.fetch);
  restore = () => { unhttps(); undo(); };
});
afterEach(async () => {
  restore(); ledger.reset();
  await new Promise((res) => server.close(res));
  delete process.env.GLUECRON_BASE_URL; delete process.env.GLUECRON_API_TOKEN;
});

const req = (body) => ({ json: async () => body, headers: new Headers(), url: 'http://localhost/api/scan/x' });
const noLeak = (what) => {
  assert.deepEqual(hostSeen, [], `${what}: the git host was reached (${JSON.stringify(hostSeen)})`);
  assert.ok(hostSeen.every((h) => !h.auth));
  assert.ok(engineCalls.every((c) => !(c.fileContents || []).some((f) => String(f.content).includes(LEAK))), `${what}: file content from the git host reached the engine`);
};

describe('a customer\'s paid run reads with no server credential from every entry point', () => {
  it('(a) the webhook scan job (runScanJob / runScan)', async () => {
    const { runScanJob } = require(path.join(ROOT, 'website', 'app', 'lib', 'scan-executor.ts'));
    const out = await runScanJob({ jobId: 'job_1', sessionId: 'cs_1', paymentIntentId: 'pi_1', repoUrl: REPO, tier: 'scan_fix', paid: true });
    assert.equal(out.skipped, false);
    assert.ok(out.result.error, 'the private repository is not checked, not read');
    noLeak('webhook job');
  });

  it('(a2) a schemeless repository (as checkout stores it) is bound, parsed and scoped the same way: not "Invalid repository URL", still no host read', async () => {
    const { runScanJob } = require(path.join(ROOT, 'website', 'app', 'lib', 'scan-executor.ts'));
    const out = await runScanJob({ jobId: 'job_2', sessionId: 'cs_1', paymentIntentId: 'pi_1', repoUrl: 'github.com/acme/widgets', tier: 'scan_fix', paid: true });
    assert.equal(out.skipped, false);
    assert.doesNotMatch(out.result.error || '', /Invalid repository URL/);
    noLeak('schemeless webhook job');
  });

  it('(b) the scan route for a customer session', async () => {
    const POST = loadRoute('website/app/api/scan/run/route.ts', {}).POST;
    const res = await POST(req({ repoUrl: REPO, sessionId: 'cs_1', tier: 'scan_fix' }));
    const body = await res.json();
    assert.ok(body.error, JSON.stringify(body).slice(0, 200));
    assert.doesNotMatch(JSON.stringify(body), new RegExp(LEAK));
    noLeak('scan route');
  });

  it('(c) the fix route for a customer (own token: the repository probe passes, hydration then reads)', async () => {
    const POST = loadRoute('website/app/api/scan/fix/route.ts', {}).POST;
    const res = await POST(req({ repoUrl: REPO, sessionId: 'cs_1', tier: 'scan_fix', customerPat: PAT, issues: [{ file: 'README.md', issue: 'x', module: 'm' }] }));
    const text = JSON.stringify(await res.json());
    assert.doesNotMatch(text, new RegExp(LEAK));
    assert.ok(ghSeen.some((r) => r.url === 'https://api.github.com/repos/acme/widgets' && r.auth === `Bearer ${PAT}`), 'the customer-token probe ran (the run got as far as reading)');
    noLeak('fix route');
  });

  it('CONTROL: the admin scan route is unscoped by design and, for a Gluecron-hosted repository, DOES read with the server token (the harness can see a leak)', async () => {
    state.admin = true;
    const POST = loadRoute('website/app/api/scan/run/route.ts', {}).POST;
    await POST(req({ repoUrl: 'https://gluecron.com/acme/widgets', tier: 'quick' }));
    assert.ok(hostSeen.length > 0 && hostSeen.some((h) => h.auth === `Bearer ${SERVER_TOKEN}`), JSON.stringify(hostSeen));
  });

  it('the admin scan of a GITHUB-hosted repository never reaches the git host with the server token (the host is stated, not guessed from the token)', async () => {
    state.admin = true;
    const POST = loadRoute('website/app/api/scan/run/route.ts', {}).POST;
    await POST(req({ repoUrl: REPO, tier: 'quick' }));
    assert.deepEqual(hostSeen, [], JSON.stringify(hostSeen));
  });
});
