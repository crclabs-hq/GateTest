'use strict';
// /checkout/success/verify is public and spends our Stripe key: it must validate
// the id first, be rate limited per client and globally (shared store, fail
// closed), and bound the Stripe call. Fakes only; Stripe is never called.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const { createLimiter } = require('../lib/rate-limit');
const core = require('../website/app/checkout/success/verify-core.js');
const { handleVerifyRequest, PER_CLIENT_LIMIT, GLOBAL_LIMIT } = core;
const { defaultFetchStripeSession } = require('../website/app/lib/full-report-auth-core.js');

const SID = 'cs_test_a1B2c3D4e5F6g7H8';
const paid = () => ({ object: 'checkout.session', status: 'complete', payment_status: 'paid', mode: 'payment', metadata: { tier: 'quick' }, customer_email: 'x@y.z', customer: 'cus_1' });

/** A real limiter with a fake shared store; `writes` counts store writes, `down` makes it throw. */
function makeLimiter(maxRequests) {
  const state = { writes: 0, down: false, counts: new Map() };
  const dbBackedFn = async (key, windowMs) => {
    if (state.down) throw new Error('store down');
    state.writes += 1;
    const n = (state.counts.get(key) || 0) + 1;
    state.counts.set(key, n);
    return { count: n, ttl: windowMs };
  };
  const l = createLimiter({ windowMs: 60_000, maxRequests, failMode: 'closed', dbBackedFn });
  return Object.assign(l, { state });
}
const reqFrom = (ip) => ({ headers: new Headers({ 'x-forwarded-for': ip }), ip });

function rig({ client = 3, global = 100, fetchImpl } = {}) {
  const calls = { stripe: 0 };
  const clientLimiter = makeLimiter(client);
  const globalLimiter = makeLimiter(global);
  const fetchStripeSession = fetchImpl || (async () => { calls.stripe += 1; return paid(); });
  const call = (id, ip = '203.0.113.7', extra = {}) =>
    handleVerifyRequest({ sessionId: id, req: reqFrom(ip), clientLimiter, globalLimiter, stripeSecretKey: 'sk_test_fake', fetchStripeSession: async (...a) => { calls.stripe += 0; return fetchStripeSession(...a); }, ...extra });
  return { calls, clientLimiter, globalLimiter, call };
}

describe('verify route: limits', () => {
  it('named limits are what the page can live with (one request per load, a handful of retries)', () => {
    assert.ok(PER_CLIENT_LIMIT.maxRequests >= 10 && PER_CLIENT_LIMIT.maxRequests <= 30);
    assert.ok(GLOBAL_LIMIT.maxRequests > PER_CLIENT_LIMIT.maxRequests && GLOBAL_LIMIT.maxRequests <= 600);
    const page = fs.readFileSync(path.join(__dirname, '..', 'website/app/checkout/success/page.tsx'), 'utf8');
    assert.doesNotMatch(page, /setInterval/, 'the page does not poll on a timer: one request per load or click');
  });

  it('within-limit polls succeed; the N+1th is 429 with Retry-After and no Stripe call', async () => {
    const r = rig({ client: 3 });
    for (let i = 0; i < 3; i++) {
      const out = await r.call(SID);
      assert.equal(out.status, 200);
      assert.equal(out.body.state, 'paid');
    }
    const stripeBefore = r.calls.stripe;
    const out = await r.call(SID);
    assert.equal(out.status, 429);
    assert.equal(out.body.state, 'rate_limited');
    assert.equal(out.body.scope, 'client');
    assert.ok(Number(out.headers['Retry-After']) >= 1);
    assert.equal(out.headers['Cache-Control'], 'no-store');
    assert.equal(r.calls.stripe, stripeBefore, 'a limited request never reaches Stripe');
  });

  it('control: a different client is unaffected by the first one being limited', async () => {
    const r = rig({ client: 1 });
    await r.call(SID, '203.0.113.7');
    assert.equal((await r.call(SID, '203.0.113.7')).status, 429);
    assert.equal((await r.call(SID, '198.51.100.9')).status, 200);
  });

  it('the global ceiling answers 429 across clients and spends no Stripe call', async () => {
    const r = rig({ client: 50, global: 2 });
    assert.equal((await r.call(SID, '198.51.100.1')).status, 200);
    assert.equal((await r.call(SID, '198.51.100.2')).status, 200);
    const out = await r.call(SID, '198.51.100.3');
    assert.equal(out.status, 429);
    assert.equal(out.body.scope, 'global');
    assert.ok(out.headers['Retry-After']);
  });

  it('a limiter store that cannot count answers 503 (not_checked), never an unmetered 200', async () => {
    const r = rig();
    r.clientLimiter.state.down = true;
    const out = await r.call(SID);
    assert.equal(out.status, 503);
    assert.equal(out.body.state, 'not_checked');
    const r2 = rig();
    r2.globalLimiter.state.down = true;
    assert.equal((await r2.call(SID)).status, 503);
  });
});

describe('verify route: id validation first', () => {
  it('malformed ids are 400 with zero Stripe calls and zero limiter writes', async () => {
    let stripe = 0;
    const r = rig({ fetchImpl: async () => { stripe += 1; return paid(); } });
    for (const bad of [null, undefined, '', 'abc', 'cs_test_', 'cs_test_short', `${SID}/../x`, `${SID}?a=1`, 'cs_prod_abcdefgh1234', `cs_live_${'a'.repeat(201)}`, ['x']]) {
      const out = await r.call(bad);
      assert.equal(out.status, 400, String(bad));
    }
    assert.equal(stripe, 0);
    assert.equal(r.clientLimiter.state.writes, 0);
    assert.equal(r.globalLimiter.state.writes, 0);
    assert.equal((await r.call(`cs_live_${'a'.repeat(200)}`)).status, 200, 'control: the longest legal id passes');
  });
});

describe('verify route: bounded Stripe call', () => {
  it('a hung lookup ends as a bounded 503 not_checked', async () => {
    const r = rig({ fetchImpl: () => new Promise(() => {}) });
    const t0 = Date.now();
    const out = await r.call(SID, '203.0.113.7', { timeoutMs: 40 });
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(out.status, 503);
    assert.deepEqual(out.body, { state: 'not_checked' });
    assert.ok(out.headers['Retry-After']);
  });

  /** Run `fn` with https.request pointed at a local server built by `handler`; reports the sockets the server saw close. */
  async function withLocal(handler, fn) {
    const https = require('node:https');
    const orig = https.request;
    const sockets = [];
    const server = http.createServer(handler);
    server.on('connection', (sock) => { const rec = { closed: false }; sock.on('close', () => { rec.closed = true; }); sockets.push(rec); });
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    https.request = (opts, cb) => http.request({ ...opts, hostname: '127.0.0.1', port: server.address().port }, cb);
    try {
      await fn(sockets);
    } finally {
      https.request = orig;
      server.closeAllConnections();
      await new Promise((res) => server.close(res));
    }
  }
  const settleMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const timeoutHandles = () => process.getActiveResourcesInfo().filter((n) => n === 'Timeout').length;

  const STALLS = {
    'accepts and never answers': () => { /* nothing */ },
    'headers, then the body stalls': (q, res) => { res.writeHead(200); res.flushHeaders(); },
    'one byte per second (idle timeout never trips)': (q, res) => {
      res.writeHead(200);
      const t = setInterval(() => res.write('x'), 100);
      res.on('close', () => clearInterval(t));
    },
  };
  for (const [name, handler] of Object.entries(STALLS)) {
    it(`the shared lookup is bounded by its own deadline and destroys the socket: ${name}`, async () => {
      await withLocal(handler, async (sockets) => {
        const t0 = Date.now();
        await assert.rejects(defaultFetchStripeSession(SID, 'sk_test_fake', 300), /timeout/);
        assert.ok(Date.now() - t0 < 1500, 'rejected at the deadline');
        await settleMs(100);
        assert.equal(sockets.length, 1);
        assert.equal(sockets[0].closed, true, 'the server saw the socket closed');
      });
    });
  }

  it('both callers are bounded by the function itself (no outer race): verify state and report access', async () => {
    const { resolveFullReportAccess } = require('../website/app/lib/full-report-auth-core.js');
    const origErr = console.error;
    console.error = () => {};
    try {
      await withLocal(STALLS['one byte per second (idle timeout never trips)'], async (sockets) => {
        const t0 = Date.now();
        const v = await core.verifyCheckoutSession({ sessionId: SID, stripeSecretKey: 'sk_test_fake', timeoutMs: 300, fetchStripeSession: (id, k, ms) => defaultFetchStripeSession(id, k, ms) });
        assert.equal(v.state, 'not_checked');
        const ok = await resolveFullReportAccess({ isAdmin: false, sessionId: 'cs_test_hung', stripeSecretKey: 'sk_test_x', fetchStripeSession: (id, k) => defaultFetchStripeSession(id, k, 300) });
        assert.equal(ok, false);
        assert.ok(Date.now() - t0 < 2500);
        await settleMs(100);
        assert.ok(sockets.length === 2 && sockets.every((s) => s.closed), 'both sockets destroyed');
      });
    } finally { console.error = origErr; }
  });

  it('control: a normal fast response resolves and leaves no timer pending', async () => {
    await withLocal((q, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(paid())); }, async () => {
      const before = timeoutHandles();
      const out = await defaultFetchStripeSession(SID, 'sk_test_fake', 60_000);
      assert.equal(out.object, 'checkout.session');
      await settleMs(20);
      assert.ok(timeoutHandles() <= before, 'the 60 s deadline timer was cleared');
    });
  });

  it('the verify route imports the shared lookup and keeps no second one', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website/app/checkout/success/verify-core.js'), 'utf8');
    assert.match(src, /require\('\.\.\/\.\.\/lib\/full-report-auth-core'\)/);
    assert.doesNotMatch(src, /https\.request|fetchStripeSessionBounded/);
  });

  it('the shared lookup rejects an oversized body with a generic error (local server, no Stripe)', async () => {
    const https = require('node:https');
    const orig = https.request;
    const server = http.createServer((q, res) => { res.write('x'.repeat(300 * 1024)); res.end('y'.repeat(10)); });
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    https.request = (opts, cb) => http.request({ ...opts, hostname: '127.0.0.1', port: server.address().port }, cb);
    try {
      await assert.rejects(defaultFetchStripeSession(SID, 'sk_test_fake', 2000), /too large|socket hang up|aborted/);
    } finally {
      https.request = orig;
      server.closeAllConnections();
      await new Promise((res) => server.close(res));
    }
  });

  it('a Stripe error is never echoed: not_checked body is only the state', async () => {
    const r = rig({ fetchImpl: async () => ({ error: { code: 'api_key_expired', message: 'Expired API Key provided: sk_live_SECRET' } }) });
    const out = await r.call(SID);
    assert.equal(out.status, 503);
    assert.doesNotMatch(JSON.stringify(out), /sk_live|Expired|api_key/);
  });
});

describe('verify route: response hygiene and page handling', () => {
  it('a paid answer carries only state, mode, tier and is no-store', async () => {
    const out = await rig().call(SID);
    assert.deepEqual(out.body, { state: 'paid', mode: 'payment', tier: 'quick' });
    assert.doesNotMatch(JSON.stringify(out), /x@y\.z|cus_1/);
    assert.equal(out.headers['Cache-Control'], 'no-store');
  });

  it('the route wires shared, fail-closed limiters and never logs the id', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website/app/checkout/success/verify/route.ts'), 'utf8');
    assert.match(src, /dbLimiter\(/);
    assert.equal((src.match(/failMode: "closed"/g) || []).length, 2);
    assert.doesNotMatch(src + fs.readFileSync(path.join(__dirname, '..', 'website/app/checkout/success/verify-core.js'), 'utf8'), /console\./);
  });

  it('the page reads any non-OK answer (429, 503) as "not checked, check again", never paid or failed', () => {
    const page = fs.readFileSync(path.join(__dirname, '..', 'website/app/checkout/success/page.tsx'), 'utf8');
    assert.match(page, /res\.ok \? res\.json\(\) : \{ state: "not_checked" \}/);
    assert.match(page, /Payment not checked/);
    assert.match(page, /Check again/);
  });
});

describe('page: verify status handling', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'website/app/checkout/success/page.tsx'), 'utf8');
  it('400 reads as not_found, 429 as a timed wait, everything else non-OK as not_checked; no polling timer', () => {
    assert.match(page, /res\.status === 400\) return \{ state: "not_found" \}/);
    assert.match(page, /res\.status === 429/);
    assert.match(page, /res\.ok \? res\.json\(\) : \{ state: "not_checked" \}/);
    assert.match(page, /state\.kind === "wait"/);
    assert.match(page, /scope === "global" \? "We are checking a lot of payments right now\."/);
    assert.match(page, /Waiting does not affect your payment/);
    assert.doesNotMatch(page, /Nothing has been charged or started by waiting|could not reach Stripe/);
    assert.match(page, /We could not confirm this payment just now/);
    assert.doesNotMatch(page, /setInterval/);
  });
});
