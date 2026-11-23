'use strict';

/**
 * A customer who paid must never be shown the unpaid view because OUR payment
 * lookup failed. resolveFullReportAccessState answers granted | denied | not_checked;
 * not_checked is a failed / timed-out / rate-limited lookup or missing configuration,
 * never "did not pay", and never a grant. The four scan routes answer 503 for it;
 * the page shows a designed "could not confirm" state with a retry and the support
 * address and no purchase control. Control pair: every definite answer is unchanged.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');

const core = require('../website/app/lib/full-report-auth-core.js');
const copy = require('../website/app/lib/payment-not-checked.js');
const { loadTsRoute } = require('./helpers/load-ts-route');

const WEB = path.join(__dirname, '..', 'website', 'app');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const PAID = { payment_status: 'paid', metadata: { tier: 'web_scan', target_url: 'https://example.com' } };

const ask = (fetchStripeSession, extra = {}) => core.resolveFullReportAccessState({
  isAdmin: false, sessionId: 'cs_test_abc', stripeSecretKey: 'sk_test_x',
  capability: 'full_report_web', url: 'https://example.com', fetchStripeSession, ...extra,
});

test('definite answers: paid grants, everything else Stripe can say is denied', async () => {
  assert.equal((await ask(async () => PAID)).access, 'granted');
  for (const [name, session] of [
    ['unpaid', { payment_status: 'unpaid', metadata: PAID.metadata }],
    ['open session', { status: 'open', payment_status: 'unpaid', metadata: PAID.metadata }],
    ['expired', { status: 'expired', payment_status: 'unpaid', metadata: PAID.metadata }],
    ['wrong tier', { payment_status: 'paid', metadata: { tier: 'wp_health', target_url: 'https://example.com' } }],
    ['wrong site', { payment_status: 'paid', metadata: { tier: 'web_scan', target_url: 'https://other.example' } }],
    ['no such session', { error: { code: 'resource_missing', type: 'invalid_request_error' } }],
  ]) {
    const r = await ask(async () => session);
    assert.equal(r.access, 'denied', name);
  }
  assert.equal((await ask(async () => PAID, { sessionId: undefined })).access, 'denied');
  assert.equal((await ask(async () => PAID, { sessionId: 'cs/../x' })).access, 'denied', 'malformed id never reaches the lookup');
  assert.equal((await ask(async () => PAID, { sessionId: true })).access, 'denied');
});

test('an unreadable or failed lookup is not_checked, never denied and never granted', async () => {
  const origErr = console.error; console.error = () => {};
  try {
    for (const [name, fetcher, key] of [
      ['network error', async () => { throw new Error('ECONNRESET'); }],
      ['timeout', async () => { throw new Error('timeout'); }],
      ['429', async () => ({ error: { type: 'rate_limit_error', code: 'rate_limit' } })],
      ['5xx html/empty body', async () => ({})],
      ['truncated JSON', async () => ({})],
      ['null', async () => null],
      ['bad key', async () => ({ error: { type: 'invalid_request_error', code: 'api_key_invalid' } })],
      ['missing key', async () => PAID, ''],
    ]) {
      const r = await ask(fetcher, key === '' ? { stripeSecretKey: '' } : {});
      assert.equal(r.access, 'not_checked', name);
      assert.equal(typeof r.reason, 'string');
    }
  } finally { console.error = origErr; }
});

test('the boolean form fails closed: only granted is true', async () => {
  const origErr = console.error; console.error = () => {};
  try {
    const b = (f) => core.resolveFullReportAccess({ isAdmin: false, sessionId: 'cs_test_abc', stripeSecretKey: 'sk_test_x', capability: 'full_report_web', url: 'https://example.com', fetchStripeSession: f });
    assert.equal(await b(async () => PAID), true);
    assert.equal(await b(async () => { throw new Error('timeout'); }), false);
    assert.equal(await b(async () => ({})), false);
  } finally { console.error = origErr; }
});

test('real transport: 429, 503 and a truncated body from the provider are not_checked; an unknown session is denied', async () => {
  const origReq = https.request;
  const origErr = console.error; console.error = () => {};
  const replies = {
    429: (res) => { res.writeHead(429, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: 'rate_limit_error' } })); },
    503: (res) => { res.writeHead(503); res.end('<html>upstream</html>'); },
    truncated: (res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"payment_status":"pa'); },
    missing: (res) => { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: 'resource_missing' } })); },
    paid: (res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(PAID)); },
  };
  const expected = { 429: 'not_checked', 503: 'not_checked', truncated: 'not_checked', missing: 'denied', paid: 'granted' };
  try {
    for (const [k, reply] of Object.entries(replies)) {
      const server = http.createServer((q, res) => reply(res));
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      https.request = (opts, cb) => http.request({ ...opts, hostname: '127.0.0.1', port: server.address().port }, cb);
      const r = await ask((id, key) => core.defaultFetchStripeSession(id, key, 2000));
      assert.equal(r.access, expected[k], k);
      await new Promise((r2) => server.close(r2));
    }
  } finally { console.error = origErr; https.request = origReq; }
});

test('a stalled provider is bounded and reads as not_checked (the report stays locked)', async () => {
  const origReq = https.request;
  const origErr = console.error; console.error = () => {};
  const server = http.createServer(() => { /* never answers */ });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  https.request = (opts, cb) => http.request({ ...opts, hostname: '127.0.0.1', port: server.address().port }, cb);
  try {
    const t0 = Date.now();
    const r = await ask((id, key) => core.defaultFetchStripeSession(id, key, 80));
    assert.equal(r.access, 'not_checked');
    assert.ok(Date.now() - t0 < 1500);
  } finally {
    console.error = origErr; https.request = origReq;
    server.closeAllConnections(); await new Promise((r) => server.close(r));
  }
});

// ── the four routes ──────────────────────────────────────────────────────
const ROUTES = ['app/api/web/scan/route.ts', 'app/api/web/scan/stream/route.ts', 'app/api/wp/scan/route.ts', 'app/api/wp/scan/stream/route.ts'];
const FAKE_RES = (body, init) => ({ status: (init && init.status) || 200, headers: (init && init.headers) || {}, body });

function load(rel, access) {
  return loadTsRoute(rel, {
    'next/server': { NextResponse: { json: FAKE_RES } },
    '@/app/lib/full-report-auth': { checkFullReportAccessState: async () => access },
    '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
    '@/app/lib/web-runtime-gate': { gateRuntimeScan: async () => ({ status: 'unavailable', reason: 'not-configured' }) },
    '@/app/lib/ssrf-guard': { resolveAndValidateUrl: async () => ({ ok: false }) },
  }).POST;
}
const REQ = { headers: { get: (h) => (/content-type/i.test(h) ? 'application/json' : null) }, json: async () => ({ url: 'https://example.com', sessionId: 'cs_test_abc' }), url: 'https://gatetest.test/api/web/scan' };
async function readBody(res) { return typeof res.text === 'function' ? JSON.parse(await res.text()) : res.body; }
const headerOf = (res, k) => (res.headers && typeof res.headers.get === 'function' ? res.headers.get(k) : res.headers && res.headers[k]);

for (const rel of ROUTES) {
  test(`${rel}: not_checked answers 503, no-store, says not checked, carries nothing paid`, async () => {
    const res = await load(rel, { access: 'not_checked', reason: 'lookup_failed' })(REQ);
    assert.equal(res.status, 503);
    assert.equal(headerOf(res, 'Cache-Control'), 'no-store');
    const body = await readBody(res);
    assert.deepEqual(body, copy.paymentNotCheckedBody());
    assert.equal(body.state, 'not_checked');
    for (const k of ['findings', 'results', 'preview', 'paywall', 'healthScore', 'fullReport', 'issues']) assert.ok(!(k in body), `no ${k}`);
    assert.doesNotMatch(body.error, /not paid|unpaid|buy|purchase|upgrade|402|403/i);
  });

  test(`${rel}: control, denied is not a 503 (the route goes on to its own checks)`, async () => {
    const res = await load(rel, { access: 'denied', reason: 'not_found' })(REQ);
    assert.notEqual(res.status, 503);
  });
}

test('every caller imports the state function (checkFullReportAccessState, a name the auth-bypass module reads as a guard) and none uses the boolean for a decision', () => {
  for (const rel of ROUTES) {
    const src = fs.readFileSync(path.join(WEB, '..', rel), 'utf8');
    assert.match(src, /checkFullReportAccessState\(req, body\)/, rel);
    assert.doesNotMatch(src, /[^\w]resolveFullReportAccess\(/, rel);
  }
});

// ── the page ─────────────────────────────────────────────────────────────
test('the page shows the designed state: retry, support address, no purchase control', () => {
  const comp = read('components/PaymentNotChecked.tsx').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(comp, /Check again/);
  assert.match(comp, /SUPPORT_EMAIL/);
  assert.match(comp, /role="status"/);
  assert.match(comp, /focus-visible:outline/);
  assert.doesNotMatch(comp, /href=["'{`]\/(pricing|checkout)|Buy|Upgrade|Pay\b|Purchase|Stripe/i);
  const flow = read('components/UrlScanFlow.tsx');
  assert.match(flow, /phase === "payment-not-checked"/);
  assert.match(flow, /status !== 503/);
  assert.match(flow, /\.state === "not_checked"/);
  assert.match(flow, /startScan\(url\.trim\(\)\)/, 'one click re-asks once; no timer');
});

test('one sentence everywhere: the checkout page says the same first two sentences; copy never names the provider or a model', () => {
  const lead = copy.PAYMENT_NOT_CHECKED_BODY.split('. ').slice(0, 2).join('. ') + '.';
  assert.ok(read('checkout/success/page.tsx').includes(lead), 'checkout success page wording');
  assert.equal(copy.PAYMENT_NOT_CHECKED_TITLE, 'Payment not checked');
  assert.doesNotMatch(copy.PAYMENT_NOT_CHECKED_BODY, /stripe|claude|anthropic|you have not paid/i);
  assert.match(copy.PAYMENT_NOT_CHECKED_BODY, /does not affect your payment/);
});

test('an unreadable provider reply logs exactly one fixed line (status, type, code); a definite denied logs nothing', async () => {
  const origReq = https.request;
  const origErr = console.error;
  const KEY = 'sk_test_SENTINELKEY123';
  const SID = 'cs_test_SESSIONSENTINEL9';
  const BODY = 'RAWBODYTEXT-secret-detail';
  const lines = [];
  console.error = (...a) => lines.push(a.map(String).join(' '));
  const cases = [
    [401, { error: { type: 'invalid_request_error', code: 'api_key_expired', message: BODY } }, /http=401 type=invalid_request_error code=api_key_expired/],
    [403, { error: { type: 'invalid_request_error', code: 'forbidden', message: BODY } }, /http=403 /],
    [429, { error: { type: 'rate_limit_error', message: BODY } }, /http=429 type=rate_limit_error code=none/],
    [500, BODY, /http=500 /],
    [200, '{"payment_status":"pa' + BODY, /http=200 /],
  ];
  try {
    for (const [status, payload, expect] of cases) {
      lines.length = 0;
      const server = http.createServer((q, res) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
      });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      https.request = (opts, cb) => http.request({ ...opts, hostname: '127.0.0.1', port: server.address().port }, cb);
      const r = await core.resolveFullReportAccessState({
        isAdmin: false, sessionId: SID, stripeSecretKey: KEY, capability: 'full_report_web', url: 'https://example.com',
        fetchStripeSession: (id, k) => core.defaultFetchStripeSession(id, k, 2000),
      });
      await new Promise((r2) => server.close(r2));
      assert.equal(r.access, 'not_checked', String(status));
      assert.equal(lines.length, 1, `one line for ${status}`);
      assert.match(lines[0], /^\[GateTest\] full-report-auth: payment lookup not checked reason=/);
      assert.match(lines[0], expect);
      for (const secret of [KEY, SID, BODY, 'example.com']) assert.ok(!lines[0].includes(secret), `${status} line leaks ${secret}`);
    }
    for (const session of [{ payment_status: 'unpaid', metadata: PAID.metadata }, { error: { code: 'resource_missing' } }, PAID]) {
      lines.length = 0;
      await core.resolveFullReportAccessState({ isAdmin: false, sessionId: SID, stripeSecretKey: KEY, capability: 'full_report_web', url: 'https://example.com', fetchStripeSession: async () => session });
      assert.equal(lines.length, 0, 'a definite answer logs nothing');
    }
  } finally { console.error = origErr; https.request = origReq; }
});
