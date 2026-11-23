'use strict';
// The paid work routes (/api/scan/run, /api/scan/fix) must tell a customer "your checkout is
// invalid" ONLY when the provider said so. An outage, a rate limit or our own bad key is "not
// checked" (503, shared sentence, no-store, Retry-After), and nothing paid starts. The routes import
// next/server and cannot be required, so the whole decision lives in paid-checkout-lookup.js and is
// driven here against a loopback stub (https.request redirected the way full-report-access-state
// does); the routes are pinned by source for the order: lookup, then claim, then work.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');

const { lookupPaidCheckout, DENIED_INVALID, DENIED_UNPAID } = require('../website/app/lib/paid-checkout-lookup.js');
const { defaultFetchStripeObject } = require('../website/app/lib/full-report-auth-core.js');
const { PAYMENT_NOT_CHECKED_BODY } = require('../website/app/lib/payment-not-checked.js');

const KEY = 'sk_test_SECRETKEYSECRETKEY';
const SID = 'cs_test_a1B2c3D4e5F6';
const session = { id: SID, object: 'checkout.session', payment_intent: 'pi_123', metadata: { tier: 'scan_fix', repo_url: 'https://github.com/o/r' }, customer: 'cus_1', customer_email: 'a@b.c' };
const piOk = { id: 'pi_123', object: 'payment_intent', status: 'succeeded', metadata: { tier: 'scan_fix' } };
const errBody = (type, code) => ({ error: { type, ...(code ? { code } : {}), message: 'detail that must not be logged' } });

/** Stub provider: `replies` maps a path prefix to [httpStatus, body|rawString]; a function value never answers. */
async function withStub(replies, fn, { hang = false } = {}) {
  const origReq = https.request;
  const origErr = console.error;
  const logs = [];
  const seen = [];
  console.error = (...a) => { logs.push(a.join(' ')); };
  const server = http.createServer((q, res) => {
    seen.push(q.url);
    if (hang) return;
    const hit = Object.entries(replies).find(([p]) => q.url.startsWith(p));
    const [st, body] = hit ? hit[1] : [404, errBody('invalid_request_error', 'resource_missing')];
    res.statusCode = st;
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  https.request = (opts, cb) => http.request({ ...opts, hostname: '127.0.0.1', port: server.address().port }, cb);
  try {
    return await fn({ logs, seen, fetchObject: (p, k) => defaultFetchStripeObject(p, k, hang ? 300 : 5000) });
  } finally { console.error = origErr; https.request = origReq; server.close(); }
}
const look = (ctx, extra = {}) => lookupPaidCheckout({ sessionId: SID, stripeSecretKey: KEY, fetchObject: ctx.fetchObject, ...extra });

describe('provider reply -> state, status, body (session lookup)', () => {
  const NOT_CHECKED = [
    ['HTTP 500 error body', [500, errBody('api_error')]],
    ['HTTP 503 html', [503, '<html>bad gateway</html>']],
    ['HTTP 429 rate limit', [429, errBody('rate_limit_error', 'rate_limit')]],
    ['HTTP 401 bad or expired key', [401, errBody('invalid_request_error', 'api_key_expired')]],
    ['HTTP 403 key lacks permission', [403, errBody('invalid_request_error', 'forbidden')]],
    ['200 empty body', [200, '']],
    ['200 truncated body', [200, '{"id":"cs_x",']],
    ['200 unknown shape', [200, { hello: 'world' }]],
    ['200 non-object', [200, '[1,2]']],
  ];
  for (const [name, reply] of NOT_CHECKED) {
    it(`${name}: 503 not_checked, shared sentence, no-store, Retry-After, PI never asked`, async () => {
      await withStub({ '/v1/checkout/sessions/': reply }, async (ctx) => {
        const r = await look(ctx);
        assert.equal(r.state, 'not_checked');
        assert.equal(r.status, 503);
        assert.deepEqual(r.body, { state: 'not_checked', error: PAYMENT_NOT_CHECKED_BODY });
        assert.equal(r.headers['Cache-Control'], 'no-store');
        assert.ok(Number(r.headers['Retry-After']) > 0);
        assert.doesNotMatch(JSON.stringify(r.body), /invalid|stripe/i);
        assert.equal(ctx.seen.length, 1, 'no second lookup after an unreadable reply');
      });
    });
  }

  const DENIED = [
    ['resource_missing (404)', [404, errBody('invalid_request_error', 'resource_missing')], DENIED_INVALID],
    ['session with no payment_intent', [200, { ...session, payment_intent: null }], DENIED_INVALID],
  ];
  for (const [name, reply, text] of DENIED) {
    it(`${name}: 402 with today's exact text`, async () => {
      await withStub({ '/v1/checkout/sessions/': reply }, async (ctx) => {
        const r = await look(ctx);
        assert.equal(r.state, 'denied');
        assert.equal(r.status, 402);
        assert.deepEqual(r.body, { error: text });
      });
    });
  }
  it('texts are byte-for-byte the ones the routes always sent', () => {
    assert.equal(DENIED_INVALID, 'Invalid or incomplete checkout session');
    assert.equal(DENIED_UNPAID, 'Payment not completed');
  });
  it('a malformed session id is a definite 402 and never reaches the provider', async () => {
    await withStub({}, async (ctx) => {
      for (const bad of ['../../v1/charges', 'cs_test_a?x=1', 'a b', '', 'x'.repeat(201)]) {
        const r = await look(ctx, { sessionId: bad });
        assert.equal(r.status, 402, bad);
        assert.deepEqual(r.body, { error: DENIED_INVALID });
      }
      assert.equal(ctx.seen.length, 0);
    });
  });
});

describe('provider reply -> state, status, body (payment intent lookup)', () => {
  const sess = { '/v1/checkout/sessions/': [200, session] };
  it('PI succeeded: paid, with both objects handed back', async () => {
    await withStub({ ...sess, '/v1/payment_intents/': [200, piOk] }, async (ctx) => {
      const r = await look(ctx);
      assert.equal(r.state, 'paid');
      assert.equal(r.session.customer, 'cus_1');
      assert.equal(r.pi.metadata.tier, 'scan_fix');
      assert.deepEqual(ctx.seen, [`/v1/checkout/sessions/${SID}`, '/v1/payment_intents/pi_123']);
    });
  });
  for (const status of ['requires_payment_method', 'processing', 'canceled', 'requires_action']) {
    it(`PI ${status}: 402 Payment not completed`, async () => {
      await withStub({ ...sess, '/v1/payment_intents/': [200, { ...piOk, status }] }, async (ctx) => {
        const r = await look(ctx);
        assert.equal(r.state, 'denied');
        assert.deepEqual([r.status, r.body], [402, { error: DENIED_UNPAID }]);
      });
    });
  }
  it('PI resource_missing: 402 Payment not completed', async () => {
    await withStub({ ...sess, '/v1/payment_intents/': [404, errBody('invalid_request_error', 'resource_missing')] }, async (ctx) => {
      const r = await look(ctx);
      assert.deepEqual([r.state, r.status, r.body], ['denied', 402, { error: DENIED_UNPAID }]);
    });
  });
  for (const [name, reply] of [['500', [500, errBody('api_error')]], ['429', [429, errBody('rate_limit_error')]], ['truncated', [200, '{"status":']], ['no status field', [200, { id: 'pi_123' }]]]) {
    it(`PI reply ${name}: not_checked 503, never "Payment not completed", never paid`, async () => {
      await withStub({ ...sess, '/v1/payment_intents/': reply }, async (ctx) => {
        const r = await look(ctx);
        assert.equal(r.state, 'not_checked');
        assert.equal(r.status, 503);
        assert.equal(r.body.state, 'not_checked');
      });
    });
  }
});

describe('transport: bounded, fail closed', () => {
  it('a provider that never answers is not_checked within the bound, not a hang', async () => {
    await withStub({}, async (ctx) => {
      const t = Date.now();
      const r = await look(ctx);
      assert.ok(Date.now() - t < 3000);
      assert.deepEqual([r.state, r.status], ['not_checked', 503]);
    }, { hang: true });
  });
  it('a refused connection is not_checked', async () => {
    const r = await lookupPaidCheckout({ sessionId: SID, stripeSecretKey: KEY, fetchObject: async () => { throw new Error('ECONNREFUSED'); } });
    assert.deepEqual([r.state, r.status], ['not_checked', 503]);
  });
  it('no key configured: not_checked 503 without calling the provider', async () => {
    let called = 0;
    const r = await lookupPaidCheckout({ sessionId: SID, stripeSecretKey: '', fetchObject: async () => { called++; return {}; } });
    assert.deepEqual([r.state, r.status, r.body.state], ['not_checked', 503, 'not_checked']);
    assert.equal(called, 0);
  });
});

describe('operator log line', () => {
  it('one line per not-checked reply: status and error type/code only, never key, id or body', async () => {
    await withStub({ '/v1/checkout/sessions/': [401, errBody('invalid_request_error', 'api_key_expired')] }, async (ctx) => {
      await look(ctx);
      assert.equal(ctx.logs.length, 1);
      assert.equal(ctx.logs[0], '[GateTest] paid-checkout: payment lookup not checked reason=provider_error http=401 type=invalid_request_error code=api_key_expired');
      for (const secret of [KEY, SID, 'detail that must not be logged']) assert.ok(!ctx.logs[0].includes(secret));
    });
  });
  it('a definite no logs nothing', async () => {
    await withStub({ '/v1/checkout/sessions/': [404, errBody('invalid_request_error', 'resource_missing')] }, async (ctx) => {
      await look(ctx);
      assert.equal(ctx.logs.length, 0);
    });
  });
});

describe('the routes: one lookup, then claim, then work', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const fix = read('website/app/api/scan/fix/route.ts');
  const run = read('website/app/api/scan/run/route.ts');
  it('scan/fix verifies (lookup) before the single-use claim', () => {
    const verify = fix.indexOf('await verifyFixPayment(input.sessionId)');
    const claim = fix.indexOf('await claimPaidRun(');
    assert.ok(verify > 0 && claim > verify, 'verify must precede the claim');
    assert.equal(fix.split('claimPaidRun(').length - 1, 1, 'exactly one claim site');
  });
  it('scan/run looks up (and returns on anything but paid) before the claim', () => {
    const look = run.indexOf('await lookupPaidCheckout(');
    const guard = run.indexOf('looked.state !== "paid"');
    const claim = run.indexOf('await claimPaidRun(');
    assert.ok(look > 0 && guard > look && claim > guard);
    assert.equal(run.split('claimPaidRun(').length - 1, 1);
  });
  it('neither route keeps its own copy of the verdict texts or its own payment transport (Doctrine 4)', () => {
    for (const src of [fix, run]) {
      assert.ok(!src.includes('Invalid or incomplete checkout session'));
      assert.ok(!src.includes('Payment not completed'));
    }
    assert.ok(!/function stripeApi/.test(fix));
    assert.ok(!run.includes('`/v1/payment_intents/${existing.payment_intent}`'));
  });
  it('not_checked responses carry no-store and Retry-After via the shared headers', () => {
    assert.match(fix, /headers: looked\.headers/);
    assert.match(run, /headers: looked\.headers/);
    assert.match(run, /PAYMENT_NOT_CHECKED_HEADERS/);
  });
});
