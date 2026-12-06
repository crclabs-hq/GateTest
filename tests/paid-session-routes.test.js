'use strict';

/**
 * The paid routes, driven for real (route-harness.js: the shipped TypeScript, only the
 * network edges are doubles): the fix route, the scan route and the webhook's scan job.
 *
 * Every dollar-relevant rule here failed on main (2026-11-11 audit, finding 3):
 *   - a paid session for repository A ran the fix route on repository B, again and again;
 *   - a customer's fix fell through to the server's own git token;
 *   - a failed scan was replayed as failed forever, and requests racing before the stamp
 *     landed each started a scan;
 *   - the webhook-started scan never ran (payment already succeeded => "already_processed").
 *
 * Doubles: Stripe is a patched https.request (no live call is possible: any other host
 * fails the test); the database is an in-memory model of the claim statements (the
 * statements themselves are proved on a real PostgreSQL in
 * tests/heavy/paid-session-claims-pg.test.js); the git host and the engine are spies.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const { loadRoute, installTsRequire } = require('./helpers/route-harness');
const ledger = require('./helpers/schema-ledger');

const ROOT = path.resolve(__dirname, '..');
const A = 'https://github.com/acme/widgets';
const B = 'https://github.com/mallory/private-stuff';

// ── the doubles ─────────────────────────────────────────────────────────────
let stripe; let claimTable; let calls; let state; let restore;

function claimsSql() {
  return async (strings, ...v) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    // The stored scan the fix is bound to (paid-fix-worklist.js / fix-stored-binding.js).
    if (text.startsWith('SELECT repo_url, status, results FROM scans')) {
      const repoForScan = v[0] === 'scan_admin_b' ? B : A;
      return [{ repo_url: repoForScan, status: 'completed', results: [{ name: 'm', status: 'failed', findings: [{ rule: 'r', severity: 'error', message: 'x', file: 'a.js', line: null }] }] }];
    }
    if (text.startsWith('INSERT INTO paid_session_claims')) {
      const [sid, kind, target, tier, max, stale] = v;
      const k = `${sid}|${kind}`; const row = claimTable.get(k);
      if (!row) { claimTable.set(k, { status: 'running', attempts: 1, target_key: target, tier, claimed_at: Date.now() }); return [{ attempts: 1 }]; }
      const reclaim = row.target_key === target && row.attempts < max && (row.status === 'failed' || (row.status === 'running' && Date.now() - row.claimed_at > stale * 1000));
      if (!reclaim) return [];
      Object.assign(row, { status: 'running', attempts: row.attempts + 1, claimed_at: Date.now() });
      return [{ attempts: row.attempts }];
    }
    if (text.startsWith('SELECT status, attempts, target_key')) { const r = claimTable.get(`${v[1]}|${v[2]}`); return r ? [{ ...r, stale: Date.now() - r.claimed_at > v[0] * 1000 }] : []; }
    const open = (r) => r && (r.status === 'running' || r.status === 'delivering');
    if (text.includes("SET status = 'done'")) { const r = claimTable.get(`${v[1]}|${v[2]}`); if (open(r)) { r.status = 'done'; r.delivery_ref = v[0]; return [{ ok: 1 }]; } return []; }
    if (text.includes("SET status = 'failed'")) { const r = claimTable.get(`${v[1]}|${v[2]}`); if (open(r)) { r.status = 'failed'; r.attempts = Math.max(r.attempts - v[0], 0); return [{ ok: 1 }]; } return []; }
    if (text.includes("SET status = 'delivering'")) { const r = claimTable.get(`${v[0]}|${v[1]}`); if (r && r.status === 'running') { r.status = 'delivering'; return [{ ok: 1 }]; } return []; }
    return [];
  };
}

function patchStripe() {
  const real = https.request;
  https.request = (opts, cb) => {
    const req = new EventEmitter(); let body = '';
    req.write = (c) => { body += c; };
    req.setTimeout = () => req;
    req.destroy = () => {};
    req.end = () => {
      const answer = () => {
        if (opts.hostname !== 'api.stripe.com') { calls.offHost.push(opts.hostname); return {}; }
        const m = /^\/v1\/(checkout\/sessions|payment_intents)\/([^/?]+)$/.exec(opts.path) || [];
        const store = m[1] === 'checkout/sessions' ? stripe.sessions : stripe.pis;
        if (opts.method === 'POST') {
          for (const [k, val] of new URLSearchParams(body)) { const mm = /^metadata\[(.+)\]$/.exec(k); if (mm && store[m[2]]) store[m[2]].metadata[mm[1]] = val; }
          return store[m[2]] ? { id: m[2], ...store[m[2]] } : {};
        }
        return store[m[2]] ? { id: m[2], ...store[m[2]] } : {};
      };
      const res = new EventEmitter(); res.statusCode = 200; // a real reply carries a status; the shared lookup reads it
      setImmediate(() => { cb(res); res.emit('data', Buffer.from(JSON.stringify(answer()))); res.emit('end'); });
    };
    return req;
  };
  return () => { https.request = real; };
}

function installDoubles() {
  const realLoad = Module._load;
  const fakeGit = {
    resolveRepoAuth: async (...a) => { calls.resolveRepoAuth.push(a); return { token: null, source: 'none', error: 'none' }; },
    loadRepoFiles: async (...a) => {
      calls.loadRepoFiles.push(a);
      if (state.gate) await state.gate;
      if (state.hostOutage) throw Object.assign(new Error('git host returned 502'), { code: 'git-host-read-failed', kind: 'host_error', httpStatus: 502 });
      if (state.readFails) throw Object.assign(new Error('repository not found (check the owner and name)'), { code: 'repo-not-found' });
      return { paths: ['a.js'], fileContents: [{ path: 'a.js', content: 'x' }], truncated: false, warning: null };
    },
    isRepoNotFound: (e) => Boolean(e && e.code === 'repo-not-found'),
    isGitHostReadError: (e) => Boolean(e && e.code === 'git-host-read-failed'),
    withoutServerCredential: (_host, _supplied, fn) => fn(),
    loadGitlabRepoFiles: async () => { throw new Error('unused'); },
  };
  const engine = { runEngineForTier: async () => ({ modules: [], totalIssues: 0, engineUsed: 'cli', engineMeta: null }), CLI_ENGINE_TIERS: new Set(['quick', 'full']) };
  Module._load = function load(request, ...rest) {
    if (/(^|\/)db$/.test(request)) return { getDb: () => claimsSql() };
    if (/gluecron-client$/.test(request)) return fakeGit;
    if (/scan-engine-dispatch$/.test(request)) return { ...realLoad.call(this, request, ...rest), ...engine };
    if (/admin-auth-origin$/.test(request)) return { isAdminRequestSameOriginAsync: async () => state.admin };
    if (/db-rate-limit$/.test(request)) return { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) };
    if (/app-installation-token$/.test(request)) return { appInstallationToken: async (...a) => { calls.installation.push(a); return 'ghs_installation_token_must_not_be_used'; } };
    return realLoad.call(this, request, ...rest);
  };
  return () => { Module._load = realLoad; };
}

const req = (body) => ({ json: async () => body, headers: new Headers(), url: 'http://localhost/api/scan/x' });
const session = (over = {}) => ({ id: 'cs_1', payment_intent: 'pi_1', customer_email: 'buyer@example.com', metadata: { tier: 'scan_fix', repo_url: A }, ...over });
const pi = (over = {}) => ({ id: 'pi_1', status: 'succeeded', metadata: { tier: 'scan_fix', repo_url: A }, ...over });
const fixBody = (over = {}) => ({ repoUrl: A, sessionId: 'cs_1', tier: 'scan_fix', issues: [{ file: 'a.js', issue: 'x', module: 'm' }], ...over });

beforeEach(() => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_fake_never_sent';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-fake-never-sent'; // the route 503s without one; no model call is reachable here (https.request is a double)
  process.env.DATABASE_URL = 'postgres://stub.invalid/none'; delete process.env.GITHUB_TOKEN; delete process.env.GATETEST_GITHUB_TOKEN;
  calls = { resolveRepoAuth: [], loadRepoFiles: [], installation: [], offHost: [] };
  state = { admin: false, gate: null, readFails: false };
  stripe = { sessions: { cs_1: session() }, pis: { pi_1: pi() } };
  claimTable = new Map();
  ledger.at(3);
  installTsRequire();
  const unstripe = patchStripe(); const unload = installDoubles();
  restore = () => { unstripe(); unload(); };
});
afterEach(() => { restore(); ledger.reset(); assert.deepEqual(calls.offHost, [], 'no host but the Stripe double was called'); });

const loadFix = () => loadRoute('website/app/api/scan/fix/route.ts', {}).POST;
const loadRun = () => loadRoute('website/app/api/scan/run/route.ts', {}).POST;
const j = async (res) => ({ status: res.status, body: await res.json() });
/** Wait for a condition instead of a fixed sleep: a loaded machine must not turn an ordering assumption into a hang. */
const until = async (cond, what) => { for (let i = 0; i < 1000; i += 1) { if (cond()) return; await new Promise((r) => setTimeout(r, 10)); } throw new Error(`timed out waiting for ${what}`); };

describe('fix route: the session is bound to its repository and consumed', () => {
  it('a session bought for repository A is refused on repository B, before any credential is looked up', async () => {
    const POST = loadFix();
    const r = await j(await POST(req(fixBody({ repoUrl: B }))));
    assert.equal(r.status, 403);
    assert.equal(r.body.reason, 'target_mismatch');
    assert.equal(calls.resolveRepoAuth.length, 0);
    assert.equal(claimTable.size, 0, 'nothing was claimed');
  });

  it('a Full-tier session cannot run a fix, and a session with no repository on it is refused', async () => {
    const POST = loadFix();
    stripe.sessions.cs_1 = session({ metadata: { tier: 'full', repo_url: A } }); stripe.pis.pi_1 = pi({ metadata: { tier: 'full', repo_url: A } });
    assert.equal((await j(await POST(req(fixBody())))).body.reason, 'tier_not_entitled');
    stripe.sessions.cs_1 = session({ metadata: { tier: 'scan_fix' } }); stripe.pis.pi_1 = pi({ metadata: { tier: 'scan_fix' } });
    assert.equal((await j(await POST(req(fixBody())))).body.reason, 'metadata_missing');
  });

  it('a session whose fix already delivered cannot run again; the server credential is never consulted', async () => {
    const POST = loadFix();
    claimTable.set('cs_1|fix', { status: 'done', attempts: 1, target_key: 'github.com/acme/widgets', claimed_at: Date.now() });
    const r = await j(await POST(req(fixBody())));
    assert.equal(r.status, 409);
    assert.equal(r.body.reason, 'already_used');
    assert.equal(calls.resolveRepoAuth.length, 0);
  });

  it('a claim stuck in delivering is never re-run: it says to contact support', async () => {
    const POST = loadFix();
    claimTable.set('cs_1|fix', { status: 'delivering', attempts: 1, target_key: 'github.com/acme/widgets', claimed_at: Date.now() - 3600_000 });
    const r = await j(await POST(req(fixBody())));
    assert.equal(r.body.reason, 'delivery_unconfirmed');
    assert.equal(calls.resolveRepoAuth.length, 0);
  });

  it('a crashed run that keeps crashing stops at the attempt bound instead of re-running forever', async () => {
    const POST = loadFix();
    claimTable.set('cs_1|fix', { status: 'running', attempts: 5, target_key: 'github.com/acme/widgets', claimed_at: Date.now() - 3600_000 });
    assert.equal((await j(await POST(req(fixBody())))).body.reason, 'attempts_exhausted');
  });

  it('the route reads the host from the same exact-host parser the binding uses: a github URL whose fragment merely mentions the other host is that github repository, and a different repository is refused', async () => {
    const trick = `${A}#gluecron.com/acme/widgets`;
    // the fragment is not the host: this IS github acme/widgets, so it passes the binding and stops at the credential check
    const same = await j(await loadFix()(req(fixBody({ repoUrl: trick }))));
    assert.deepEqual([same.status, same.body.reason], [403, 'no_proving_credential']);
    claimTable.clear();
    // a different repository carrying the bound one in its fragment is refused before any work
    const other = await j(await loadFix()(req(fixBody({ repoUrl: 'https://github.com/acme/widgets-evil#github.com/acme/widgets' }))));
    assert.deepEqual([other.status, other.body.reason], [403, 'target_mismatch']);
    assert.equal(calls.resolveRepoAuth.length, 0);
    assert.equal(claimTable.get('cs_1|fix'), undefined, 'refused at the binding, before any claim');
  });

  it('a run in progress is not started a second time', async () => {
    const POST = loadFix();
    claimTable.set('cs_1|fix', { status: 'running', attempts: 1, target_key: 'github.com/acme/widgets', claimed_at: Date.now() });
    assert.equal((await j(await POST(req(fixBody())))).body.reason, 'in_progress');
  });

  it('after a recorded failure the customer may retry: the claim is won, then freed again when no credential proves access', async () => {
    const POST = loadFix();
    claimTable.set('cs_1|fix', { status: 'failed', attempts: 1, target_key: 'github.com/acme/widgets', claimed_at: Date.now() });
    const r = await j(await POST(req(fixBody())));
    assert.equal(r.status, 403, 'it got past the claim to the credential check');
    assert.equal(r.body.reason, 'no_proving_credential');
    assert.deepEqual({ status: claimTable.get('cs_1|fix').status, attempts: claimTable.get('cs_1|fix').attempts }, { status: 'failed', attempts: 1 });
    assert.equal((await j(await POST(req(fixBody())))).body.reason, 'no_proving_credential', 'and again');
  });

  it('a customer request never reaches the server token: no signed-in owner means 403 and zero resolveRepoAuth calls', async () => {
    process.env.GITHUB_TOKEN = 'ghp_server_env_token_that_must_not_be_used';
    const POST = loadFix();
    const r = await j(await POST(req(fixBody())));
    assert.equal(r.status, 403);
    assert.match(r.body.error + r.body.hint, /sign in|install/i);
    assert.equal(calls.resolveRepoAuth.length, 0);
    assert.doesNotMatch(JSON.stringify(r.body), /ghp_server_env_token/);
  });

  it('the operator (admin session) still resolves the server token, and needs no purchase (control)', async () => {
    state.admin = true;
    const POST = loadFix();
    const r = await j(await POST(req(fixBody({ sessionId: undefined, scanId: 'scan_admin_b', repoUrl: B }))));
    assert.equal(calls.resolveRepoAuth.length, 1, 'the admin path asked for the server credential');
    assert.equal(r.status, 503, 'the double has no token, so the route says so');
    assert.equal(claimTable.size, 0, 'admin runs are not claims');
  });
});

describe('scan route: one scan per purchase, a failure is retryable, a race starts one', () => {
  const runBody = (over = {}) => ({ repoUrl: A, sessionId: 'cs_1', tier: 'scan_fix', ...over });

  it('a session for repository A is refused on repository B, and a URL-tier session is refused', async () => {
    const POST = loadRun();
    assert.equal((await j(await POST(req(runBody({ repoUrl: B }))))).body.reason, 'target_mismatch');
    stripe.sessions.cs_1 = session({ metadata: { tier: 'web_scan', repo_url: A } }); stripe.pis.pi_1 = pi({ metadata: { tier: 'web_scan', repo_url: A } });
    assert.equal((await j(await POST(req(runBody())))).body.reason, 'tier_not_entitled');
    assert.equal(calls.loadRepoFiles.length, 0);
  });

  it('the scan route parses by exact host (repo-url.js): the same trick URL is read as the github repository it is, never the other host', async () => {
    const r = await j(await loadRun()(req(runBody({ repoUrl: `${A}#gluecron.com/acme/widgets` }))));
    assert.equal(r.status, 200);
    assert.deepEqual(calls.loadRepoFiles[0].slice(0, 2), ['acme', 'widgets']);
    assert.equal(claimTable.get('cs_1|scan').target_key, 'github.com/acme/widgets');
  });

  it('a scan that failed can be retried (it used to replay the cached failure forever)', async () => {
    const POST = loadRun();
    state.readFails = true;
    const first = await j(await POST(req(runBody())));
    assert.equal(first.body.status, 'failed');
    assert.equal(stripe.pis.pi_1.metadata.scan_status, 'failed');
    assert.equal(claimTable.get('cs_1|scan').status, 'failed');
    state.readFails = false;
    const second = await j(await POST(req(runBody())));
    assert.equal(second.body.status, 'complete');
    assert.equal(calls.loadRepoFiles.length, 2, 'the retry really ran');
    assert.equal(claimTable.get('cs_1|scan').status, 'done');
  });

  it('a delivered scan is not run again: the replay is cached', async () => {
    const POST = loadRun();
    assert.equal((await j(await POST(req(runBody())))).body.status, 'complete');
    const again = await j(await POST(req(runBody())));
    assert.equal(again.body.cached, true);
    assert.equal(calls.loadRepoFiles.length, 1);
  });

  it('requests racing before anything is stamped start exactly one scan', async () => {
    const POST = loadRun();
    let release; state.gate = new Promise((r) => { release = r; });
    let answered = 0;
    const racers = Array.from({ length: 4 }, () => POST(req(runBody())).then((r) => j(r).then((x) => { answered += 1; return x; })));
    await until(() => calls.loadRepoFiles.length === 1 && answered === 3, 'the three losers to be refused while the winner holds the scan');
    release();
    const results = await Promise.all(racers);
    assert.equal(calls.loadRepoFiles.length, 1, 'one scan for four requests');
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409]);
  });

  it('a customer scan reads with no server token: a private repository is read anonymously or not at all', async () => {
    process.env.GITHUB_TOKEN = 'ghp_server_env_token_that_must_not_be_used';
    const POST = loadRun();
    await POST(req(runBody()));
    assert.equal(calls.resolveRepoAuth.length, 0);
    assert.equal(calls.loadRepoFiles[0][3], '', 'the token handed to the tree read is empty');
  });
});

describe('webhook-started paid scan (item 5) and its race with the browser', () => {
  const jobParams = (over = {}) => ({ jobId: 'job_1', sessionId: 'cs_1', paymentIntentId: 'pi_1', repoUrl: A, tier: 'scan_fix', scanId: undefined, paid: true, ...over });
  const loadExecutor = () => require(path.join(ROOT, 'website', 'app', 'lib', 'scan-executor.ts'));

  it('runs even though the payment is already succeeded (charge-upfront), and never touches the server token', async () => {
    const { runScanJob } = loadExecutor();
    const out = await runScanJob(jobParams());
    assert.equal(out.skipped, false, `skipped: ${out.reason}`);
    assert.equal(out.result.status, 'complete');
    assert.equal(calls.loadRepoFiles.length, 1);
    assert.equal(calls.resolveRepoAuth.length, 0);
    assert.equal(calls.loadRepoFiles[0][3], '', 'anonymous read');
    assert.equal(calls.installation.length, 0, 'the App installation is never asked about for a webhook job (nobody is proven)');
    assert.equal(claimTable.get('cs_1|scan').status, 'done');
  });

  it('a repository the App is installed on is still read anonymously: a named repository is not a proven owner', async () => {
    process.env.GITHUB_TOKEN = 'ghp_server_env_token_that_must_not_be_used';
    const { runScanJob } = loadExecutor();
    await runScanJob(jobParams({ repoUrl: B }));
    assert.equal(calls.installation.length, 0);
    assert.equal(calls.resolveRepoAuth.length, 0);
    assert.equal(calls.loadRepoFiles[0][3], '');
  });

  it('a private repository ends not checked, frees the claim without counting a try, and a later signed-in run wins it', async () => {
    const { runScanJob } = loadExecutor();
    state.readFails = true;
    const out = await runScanJob(jobParams());
    assert.equal(out.result.status, 'failed');
    assert.match(out.result.error, /^Not checked: .*sign in as the repository's owner/i);
    assert.deepEqual({ s: claimTable.get('cs_1|scan').status, a: claimTable.get('cs_1|scan').attempts }, { s: 'failed', a: 0 });
    state.readFails = false;
    const run = await j(await loadRun()(req({ repoUrl: A, sessionId: 'cs_1', tier: 'scan_fix' })));
    assert.equal(run.body.status, 'complete');
    assert.equal(claimTable.get('cs_1|scan').status, 'done');
  });

  it('the host and repository come from the exact-host parser: a github URL that merely mentions the other host scans github acme/widgets, never x/y', async () => {
    const { runScanJob } = loadExecutor();
    const out = await runScanJob(jobParams({ repoUrl: `${A}#gluecron.com/x/y` }));
    assert.equal(out.skipped, false);
    assert.deepEqual(calls.loadRepoFiles[0].slice(0, 2), ['acme', 'widgets']);
  });

  it('a repository typed without a scheme (what checkout accepts and stores) is bound AND scanned as the same github repository', async () => {
    const { runScanJob } = loadExecutor();
    for (const typed of ['github.com/acme/widgets', 'www.github.com/acme/widgets']) {
      calls.loadRepoFiles.length = 0; claimTable.clear();
      const out = await runScanJob(jobParams({ repoUrl: typed }));
      assert.equal(out.skipped, false, `${typed}: ${out.reason}`);
      assert.deepEqual(calls.loadRepoFiles[0].slice(0, 2), ['acme', 'widgets'], typed);
    }
  });

  it('a git-host outage keeps its own reason (not rewritten to "not public") and counts as a failed try', async () => {
    const { runScanJob } = loadExecutor();
    state.hostOutage = true;
    const out = await runScanJob(jobParams());
    assert.match(out.result.error, /git host returned 502/);
    assert.doesNotMatch(out.result.error, /not public/);
    assert.deepEqual({ s: claimTable.get('cs_1|scan').status, a: claimTable.get('cs_1|scan').attempts }, { s: 'failed', a: 1 });
  });

  it('a webhook retry loses the claim and starts nothing', async () => {
    const { runScanJob } = loadExecutor();
    await runScanJob(jobParams());
    const retry = await runScanJob(jobParams());
    assert.equal(retry.skipped, true);
    assert.match(retry.reason, /^already_claimed/);
    assert.equal(calls.loadRepoFiles.length, 1);
  });

  it('the browser reaching /api/scan/run after the webhook starts no second scan', async () => {
    const { runScanJob } = loadExecutor();
    await runScanJob(jobParams());
    const POST = loadRun();
    const r = await j(await POST(req({ repoUrl: A, sessionId: 'cs_1', tier: 'scan_fix' })));
    assert.equal(r.body.cached, true);
    assert.equal(calls.loadRepoFiles.length, 1);
  });

  it('the webhook arriving while the browser scan runs starts no second scan (control for the other order)', async () => {
    const { runScanJob } = loadExecutor();
    const POST = loadRun();
    let release; state.gate = new Promise((r) => { release = r; });
    const browser = POST(req({ repoUrl: A, sessionId: 'cs_1', tier: 'scan_fix' })).then(j);
    await until(() => calls.loadRepoFiles.length === 1, 'the browser scan to be running');
    const hook = await runScanJob(jobParams());
    release();
    assert.equal(hook.skipped, true);
    assert.equal((await browser).body.status, 'complete');
    assert.equal(calls.loadRepoFiles.length, 1);
  });

  it('a failed webhook scan frees the claim so the browser (or a retry) can run it', async () => {
    const { runScanJob } = loadExecutor();
    state.readFails = true;
    const failed = await runScanJob(jobParams());
    assert.equal(failed.result.status, 'failed');
    assert.equal(claimTable.get('cs_1|scan').status, 'failed');
    state.readFails = false;
    assert.equal((await runScanJob(jobParams())).skipped, false);
  });

  it('with the claim store unreadable nothing runs and it says why (not a silent skip, not a free run)', async () => {
    ledger.at(1);
    const { runScanJob } = loadExecutor();
    const out = await runScanJob(jobParams());
    assert.equal(out.skipped, true);
    assert.match(out.reason, /^claim_not_checked/);
    assert.equal(calls.loadRepoFiles.length, 0);
  });
});
