'use strict';

/**
 * GT-F.38 control-pair tests: paid fix-tier allow-list on `/api/scan/fix`.
 * Covers both the pure allow-list helper (`website/app/lib/fix-tier-allowlist.js` +
 * `paid-session.js`) and the real `POST /api/scan/fix` route handler via `route-harness.js`.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const { loadRoute, installTsRequire } = require('./helpers/route-harness');
const ledger = require('./helpers/schema-ledger');

const {
  FIX_ELIGIBLE_TIERS, normalizeFixTier, isFixEligibleTier,
  resolveAuthoritativeFixTier, assertFixTierAllowed,
} = require('../website/app/lib/fix-tier-allowlist.js');
const { decidePaidSession } = require('../website/app/lib/paid-session.js');
const { API_ERROR_COPY } = require('../website/app/lib/api-error.js');

const REPO = 'https://github.com/acme/widgets';
const MCP_KEY = `gtmcp_${'a'.repeat(64)}`;
const VENDOR_OR_INTERNAL_LEAK = /anthropic|claude|stripe|sk_test|sk-ant|postgres|stack|at \S+:\d+/i;

describe('fix-tier allow-list helper (pure unit + paid-session alignment)', () => {
  it('positive controls: accepts scan_fix, forensic, and nuclear (normalized to canonical ids)', () => {
    assert.deepEqual([...FIX_ELIGIBLE_TIERS], ['scan_fix', 'forensic', 'nuclear']);
    for (const ok of ['scan_fix', 'forensic', 'nuclear', '  SCAN_FIX  ', 'Forensic']) {
      assert.equal(isFixEligibleTier(ok), true, ok);
    }
    assert.equal(normalizeFixTier('scan_fix'), 'scan_fix');
    assert.equal(normalizeFixTier('forensic'), 'nuclear');
    assert.equal(normalizeFixTier('nuclear'), 'nuclear');
    assert.deepEqual(assertFixTierAllowed('scan_fix'), { ok: true, tier: 'scan_fix' });
    assert.deepEqual(assertFixTierAllowed('forensic'), { ok: true, tier: 'nuclear' });
    assert.deepEqual(assertFixTierAllowed('nuclear'), { ok: true, tier: 'nuclear' });
  });

  it('negative controls: refuses quick, full, free, URL/subscription, unknown, and empty/missing tiers with 403 + private, no-store', () => {
    const refused = ['quick', 'full', 'free', 'web_scan', 'wp_health', 'continuous', 'mcp', 'enterprise', 'scan+fix', 'scanFix', 'admin', 'bogus', '__proto__', 'constructor', 'toString'];
    for (const tier of refused) {
      assert.equal(isFixEligibleTier(tier), false, tier);
      const res = assertFixTierAllowed(tier);
      assert.deepEqual([res.ok, res.status, res.headers['Cache-Control'], res.body.code, res.body.reason], [false, 403, 'private, no-store', 'fix_tier_not_allowed', 'tier_not_entitled'], tier);
      assert.doesNotMatch(res.body.error, VENDOR_OR_INTERNAL_LEAK, tier);
    }
    for (const missing of [undefined, null, '', '   ', 123, {}]) {
      assert.equal(isFixEligibleTier(missing), false, JSON.stringify(missing));
      const res = assertFixTierAllowed(missing);
      assert.deepEqual([res.ok, res.status, res.headers['Cache-Control'], res.body.code, res.body.reason], [false, 403, 'private, no-store', 'fix_tier_not_allowed', 'metadata_missing']);
      assert.doesNotMatch(res.body.error, VENDOR_OR_INTERNAL_LEAK);
    }
  });

  it('resolveAuthoritativeFixTier accepts agreeing metadata and refuses conflicting session vs PaymentIntent tiers fail-closed', () => {
    assert.deepEqual(resolveAuthoritativeFixTier('scan_fix', 'scan_fix'), { ok: true, tier: 'scan_fix' });
    assert.deepEqual(resolveAuthoritativeFixTier('forensic', 'nuclear'), { ok: true, tier: 'forensic' });
    assert.deepEqual(resolveAuthoritativeFixTier('scan_fix', undefined), { ok: true, tier: 'scan_fix' });
    assert.deepEqual(resolveAuthoritativeFixTier(undefined, 'forensic'), { ok: true, tier: 'forensic' });
    assert.deepEqual(resolveAuthoritativeFixTier(undefined, undefined), { ok: true, tier: undefined });
    for (const [s, p] of [['scan_fix', 'quick'], ['quick', 'scan_fix'], ['full', 'forensic'], ['nuclear', 'full']]) {
      const r = resolveAuthoritativeFixTier(s, p);
      assert.deepEqual([r.ok, r.status, r.headers['Cache-Control'], r.body.code, r.body.reason], [false, 403, 'private, no-store', 'fix_tier_not_allowed', 'tier_not_entitled'], `${s} vs ${p}`);
    }
  });

  it('paid-session decidePaidSession shares the same fix allow-list (forensic, nuclear, scan_fix pass; quick, full, free fail)', () => {
    const ask = (tier) => decidePaidSession({ capability: 'fix', session: { paid: true, tier, repoUrl: REPO }, target: { repoUrl: REPO } });
    assert.equal(ask('scan_fix').ok, true);
    assert.deepEqual([ask('forensic').ok, ask('forensic').tier], [true, 'nuclear']);
    assert.equal(ask('nuclear').ok, true);
    for (const bad of ['quick', 'full', 'free', 'unknown']) {
      assert.deepEqual([ask(bad).ok, ask(bad).reason], [false, 'tier_not_entitled'], bad);
    }
    assert.ok(API_ERROR_COPY.fix_tier_not_allowed, 'fix_tier_not_allowed is registered in api-error.js');
  });
});

const TEST_ENV_KEYS = ['STRIPE_SECRET_KEY', 'ANTHROPIC_API_KEY', 'DATABASE_URL', 'GITHUB_TOKEN', 'GATETEST_GITHUB_TOKEN'];

describe('POST /api/scan/fix route enforces fix-tier allow-list fail-closed', () => {
  let stripe; let mcpRow; let calls; let restore; let savedEnv;

  function fakeSql() {
    return async (strings, ...v) => {
      const text = strings.join('?').replace(/\s+/g, ' ').trim();
      if (text.startsWith('SELECT repo_url, status, results FROM scans')) {
        calls.scanReads += 1;
        return [{ repo_url: REPO, status: 'completed', results: [{ name: 'security', status: 'failed', findings: [{ rule: 'sec:eval', severity: 'error', message: 'eval of untrusted string', file: 'src/a.js', line: 4 }] }] }];
      }
      if (text.startsWith('INSERT INTO paid_session_claims')) {
        calls.claims.push({ sessionId: v[0], kind: v[1], target: v[2], tier: v[3] });
        return [{ attempts: 1 }];
      }
      return [];
    };
  }

  function patchStripe() {
    const real = https.request;
    https.request = (opts, cb) => {
      const req = new EventEmitter();
      req.write = () => {}; req.setTimeout = () => req; req.destroy = () => {};
      req.end = () => {
        if (opts.hostname !== 'api.stripe.com') {
          calls.offHost.push(opts.hostname);
          req.emit('error', new Error('unexpected outbound host'));
          return;
        }
        calls.stripeLookups += 1;
        const m = /^\/v1\/(checkout\/sessions|payment_intents)\/([^/?]+)$/.exec(opts.path) || [];
        const store = m[1] === 'checkout/sessions' ? stripe.sessions : stripe.pis;
        const payload = store[m[2]] ? { id: m[2], ...store[m[2]] } : {};
        const res = new EventEmitter(); res.statusCode = 200;
        setImmediate(() => { cb(res); res.emit('data', Buffer.from(JSON.stringify(payload))); res.emit('end'); });
      };
      return req;
    };
    return () => { https.request = real; };
  }

  function installDoubles(realFetch) {
    global.fetch = async (url) => { calls.fetches.push(String(url)); throw new Error('no outbound fetch allowed in tier-gate test'); };
    const realLoad = Module._load;
    const fakeGit = {
      resolveRepoAuth: async (...args) => { calls.resolveRepoAuth.push(args); return { token: null, source: 'none', error: 'none' }; },
      loadRepoFiles: async () => ({ paths: [], fileContents: [], truncated: false, warning: null }),
      isRepoNotFound: () => false, isGitHostReadError: () => false, withoutServerCredential: (_h, _t, fn) => fn(),
    };
    Module._load = function load(request, ...rest) {
      if (/(^|\/)db$/.test(request)) return { getDb: () => fakeSql() };
      if (/gluecron-client$/.test(request)) return fakeGit; // retired-ok: literal module filename compatibility stub
      if (/admin-auth-origin$/.test(request)) return { isAdminRequestSameOriginAsync: async () => false };
      if (/db-rate-limit$/.test(request)) return { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) };
      if (/mcp-subscription-store$/.test(request)) return { findByApiKey: async (_sql, key) => (key === MCP_KEY ? mcpRow : null) };
      return realLoad.call(this, request, ...rest);
    };
    return () => { Module._load = realLoad; global.fetch = realFetch; };
  }

  const makeReq = (body, headers = {}) => ({ json: async () => body, headers: new Headers(headers), url: 'http://localhost/api/scan/fix' });
  const setPaidTier = (sessionTier, piTier = sessionTier) => {
    stripe.sessions.cs_1 = { id: 'cs_1', payment_intent: 'pi_1', customer_email: 'buyer@example.com', metadata: sessionTier === undefined ? { repo_url: REPO } : { tier: sessionTier, repo_url: REPO } };
    stripe.pis.pi_1 = { id: 'pi_1', status: 'succeeded', metadata: piTier === undefined ? { repo_url: REPO } : { tier: piTier, repo_url: REPO } };
  };
  const fixBody = (over = {}) => ({ repoUrl: REPO, sessionId: 'cs_1', tier: 'scan_fix', issues: [{ file: 'src/a.js', line: 4, module: 'security', issue: 'eval of untrusted string' }], ...over });
  const invoke = async (body, headers) => {
    const POST = loadRoute('website/app/api/scan/fix/route.ts', {}).POST;
    const res = await POST(makeReq(body, headers));
    return { status: res.status, cacheControl: res.headers.get('cache-control'), body: await res.json() };
  };

  beforeEach(() => {
    savedEnv = Object.fromEntries(TEST_ENV_KEYS.map((k) => [k, process.env[k]]));
    process.env.STRIPE_SECRET_KEY = 'sk_test_fake_never_sent';
    process.env.ANTHROPIC_API_KEY = 'sk-ant-fake_never_sent';
    process.env.DATABASE_URL = 'postgres://stub.invalid/none';
    delete process.env.GITHUB_TOKEN; delete process.env.GATETEST_GITHUB_TOKEN;
    calls = { scanReads: 0, claims: [], resolveRepoAuth: [], fetches: [], stripeLookups: 0, offHost: [] };
    mcpRow = null; stripe = { sessions: {}, pis: {} };
    ledger.at(3); installTsRequire();
    const unstripe = patchStripe(); const unload = installDoubles(global.fetch);
    restore = () => { unstripe(); unload(); };
  });

  afterEach(() => {
    restore(); ledger.reset();
    for (const k of TEST_ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    assert.deepEqual(calls.offHost, [], 'no unexpected outbound host was contacted');
  });

  it('negative control: Quick payment is refused 403 with Cache-Control: private, no-store even if body claims scan_fix', async () => {
    setPaidTier('quick');
    const r = await invoke(fixBody({ tier: 'scan_fix' }));
    assert.deepEqual([r.status, r.cacheControl, r.body.code, r.body.reason], [403, 'private, no-store', 'fix_tier_not_allowed', 'tier_not_entitled']);
    assert.doesNotMatch(JSON.stringify(r.body), VENDOR_OR_INTERNAL_LEAK);
    assert.deepEqual([calls.scanReads, calls.claims.length, calls.resolveRepoAuth.length, calls.fetches.length], [0, 0, 0, 0]);
  });

  it('negative control: Full payment is refused 403 with Cache-Control: private, no-store even if body claims forensic', async () => {
    setPaidTier('full');
    const r = await invoke(fixBody({ tier: 'forensic' }));
    assert.deepEqual([r.status, r.cacheControl, r.body.code, r.body.reason], [403, 'private, no-store', 'fix_tier_not_allowed', 'tier_not_entitled']);
    assert.doesNotMatch(JSON.stringify(r.body), VENDOR_OR_INTERNAL_LEAK);
    assert.deepEqual([calls.scanReads, calls.claims.length, calls.fetches.length], [0, 0, 0]);
  });

  it('negative control: free, unknown, URL/subscription, empty, and missing tiers are refused fail-closed with 403', async () => {
    for (const [tier, expectedReason] of [['free', 'tier_not_entitled'], ['web_scan', 'tier_not_entitled'], ['wp_health', 'tier_not_entitled'], ['continuous', 'tier_not_entitled'], ['mcp', 'tier_not_entitled'], ['unknown_tier', 'tier_not_entitled'], ['', 'metadata_missing'], [undefined, 'metadata_missing']]) {
      calls.scanReads = 0; calls.claims.length = 0;
      setPaidTier(tier);
      const r = await invoke(fixBody());
      assert.deepEqual([r.status, r.cacheControl, r.body.code, r.body.reason], [403, 'private, no-store', 'fix_tier_not_allowed', expectedReason], `tier=${String(tier)}`);
      assert.doesNotMatch(JSON.stringify(r.body), VENDOR_OR_INTERNAL_LEAK, `tier=${String(tier)}`);
      assert.deepEqual([calls.scanReads, calls.claims.length], [0, 0], `tier=${String(tier)}`);
    }
  });

  it('negative control: conflicting checkout session vs PaymentIntent tier metadata is refused 403 fail-closed', async () => {
    setPaidTier('scan_fix', 'quick');
    const r = await invoke(fixBody());
    assert.deepEqual([r.status, r.cacheControl, r.body.code, r.body.reason], [403, 'private, no-store', 'fix_tier_not_allowed', 'tier_not_entitled']);
    assert.deepEqual([calls.scanReads, calls.claims.length], [0, 0]);
  });

  it('positive control: Scan+Fix (scan_fix) payment passes the tier gate and enters the fix pipeline', async () => {
    setPaidTier('scan_fix');
    const r = await invoke(fixBody({ tier: 'scan_fix' }));
    assert.equal(r.body.reason, 'no_proving_credential', 'reached credential check past tier, binding, worklist, and claim gates');
    assert.deepEqual([calls.scanReads, calls.claims.length, calls.claims[0].tier], [1, 1, 'scan_fix']);
  });

  it('positive control: Forensic payment passes the tier gate for both forensic and nuclear metadata ids', async () => {
    for (const forensicId of ['forensic', 'nuclear']) {
      calls.scanReads = 0; calls.claims.length = 0;
      setPaidTier(forensicId);
      const r = await invoke(fixBody({ tier: forensicId }));
      assert.equal(r.body.reason, 'no_proving_credential', `${forensicId} reached credential check past tier gate`);
      assert.deepEqual([calls.scanReads, calls.claims.length, calls.claims[0].tier], [1, 1, 'nuclear'], forensicId);
    }
  });

  it('positive control: authorized MCP key passes without a checkout session; inactive MCP key is refused 402', async () => {
    mcpRow = { status: 'active', stripeSubscriptionId: 'sub_mcp_1', customerEmail: 'mcp@example.com' };
    const allowed = await invoke(fixBody({ sessionId: undefined, scanId: 'scan_mcp_1', tier: 'full' }), { authorization: `Bearer ${MCP_KEY}` });
    assert.equal(allowed.body.reason, 'no_proving_credential', 'active MCP key passed auth gate to credential check');
    assert.equal(calls.stripeLookups, 0, 'MCP key path does not look up a checkout session');

    mcpRow = { status: 'canceled', stripeSubscriptionId: 'sub_mcp_1', customerEmail: 'mcp@example.com' };
    const refused = await invoke(fixBody({ sessionId: undefined, scanId: 'scan_mcp_1', tier: 'full' }), { authorization: `Bearer ${MCP_KEY}` });
    assert.deepEqual([refused.status, refused.body.code], [402, 'mcp_subscription_inactive']);
  });
});
