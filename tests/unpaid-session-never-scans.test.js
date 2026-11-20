'use strict';

// =============================================================================
// A checkout session that COMPLETED without being paid must not run a paid scan;
// a session paid later by a delayed method runs its scan once, when the payment
// succeeds. Before this, runScanJob hardcoded `paid: true` into decidePaidSession
// (so its not_paid refusal could never fire) and the webhook ran the scan on every
// checkout.session.completed whatever payment_status said.
//
// The REAL webhook route runs (real signature check); its edges are doubles: the
// scan job (a recorder that keeps the consume-once claim the real job takes, proved
// in tests/paid-session-routes.test.js and tests/heavy/paid-session-claims-pg.test.js),
// the database (a statement recorder) and `after`.
// =============================================================================

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const WEBHOOK_SECRET = 'whsec_test_fixture';
process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
process.env.STRIPE_SECRET_KEY = 'sk_test_fake_never_sent';
after(() => { delete process.env.STRIPE_WEBHOOK_SECRET; delete process.env.STRIPE_SECRET_KEY; });

const { loadTsRoute } = require('./helpers/load-ts-route');

let scanCalls; let ran; let claimed; let afterJobs; let statements; let errors; let otherLogs;
let webhook;

function load() {
  const NextResponse = { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) };
  const sql = (strings, ...v) => { statements.push({ text: strings.join('?').replace(/\s+/g, ' ').trim(), v }); return Promise.resolve([]); };
  return loadTsRoute('app/api/stripe-webhook/route.ts', {
    'next/server': { NextResponse, after: (fn) => { afterJobs.push(fn); } },
    '../../lib/scan-executor': {
      runScanJob: async (p) => {
        scanCalls.push(p);
        if (p.paid !== true) return { skipped: true, reason: 'not_entitled:not_paid' };
        if (claimed.has(p.sessionId)) return { skipped: true, reason: 'already_claimed:' };
        claimed.add(p.sessionId);
        ran.push(p.sessionId);
        return { skipped: false, result: { status: 'complete' } };
      },
    },
    '../../lib/server-spend-guard': { withPaidRun: async (_p, fn) => fn() },
    '../../lib/db': { getDb: () => sql },
    '@/app/lib/db': { getDb: () => sql },
    // the events carry an id (the log line names it), so they pass the once-per-event ledger: a fresh claim each time
    '@/app/lib/stripe-event-ledger': {
      claimEvent: async () => 'claimed', finishEvent: async () => {}, recordLifecycle: async () => true, lifecycleOf: async () => null,
    },
  });
}

function signed(event) {
  const payload = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${payload}`).digest('hex');
  return { text: async () => payload, headers: new Headers({ 'stripe-signature': `t=${t},v1=${v1}` }) };
}
const ev = (type, over = {}) => ({
  id: 'evt_test_unpaid',
  type,
  data: { object: {
    id: 'cs_test_unpaid', mode: 'payment', payment_intent: 'pi_1', payment_status: 'paid',
    customer_email: 'buyer@example.com',
    customer_details: { email: 'buyer@example.com', name: 'Pat Buyer', address: { line1: '1 Example Street', postal_code: '90210' } },
    metadata: { tier: 'scan_fix', repo_url: 'https://github.com/acme/widgets' },
    ...over,
  } },
});
const deliver = async (event) => {
  const res = await webhook.POST(signed(event));
  for (const job of afterJobs.splice(0)) await job();
  return res;
};

beforeEach(() => {
  scanCalls = []; ran = []; claimed = new Set(); afterJobs = []; statements = []; errors = []; otherLogs = [];
  const realError = console.error;
  console.error = (...a) => { errors.push(a); };
  process.on('exit', () => { console.error = realError; });
  // Every other console channel too: an e-mail sent to console.log is the same leak (review of 1e2915fd).
  for (const k of ['log', 'warn', 'info', 'debug']) {
    const real = console[k];
    console[k] = (...a) => { otherLogs.push(a); };
    process.on('exit', () => { console[k] = real; });
  }
  webhook = load();
});

describe('webhook: a completed session that is not paid runs nothing', () => {
  // The log line carries the event's id and type only (logPii: a session id is a
  // checkout credential), never the customer's e-mail, name or address.
  it('completed + unpaid: 200, no scan, no claim, no scan row, logged once with the event id and type only', async () => {
    const res = await deliver(ev('checkout.session.completed', { payment_status: 'unpaid' }));
    assert.equal(res.status, 200);
    assert.equal(scanCalls.length, 0);
    assert.equal(claimed.size, 0);
    assert.equal(statements.length, 0, 'no scan or customer row was written');
    const logs = errors.filter((e) => String(e[0]).includes('completed unpaid'));
    assert.equal(logs.length, 1);
    assert.deepEqual(logs[0][1], { eventId: 'evt_test_unpaid', eventType: 'checkout.session.completed' });
    const logged = JSON.stringify([errors, otherLogs]);
    for (const leak of [/buyer@example\.com/, /Pat Buyer/, /1 Example Street/, /90210/, /cs_test_unpaid/]) assert.doesNotMatch(logged, leak);
  });

  it('control: completed + paid runs the scan, passing paid: true', async () => {
    const res = await deliver(ev('checkout.session.completed'));
    assert.equal(res.status, 200);
    assert.equal(scanCalls.length, 1);
    assert.equal(scanCalls[0].paid, true);
    assert.equal(claimed.has('cs_test_unpaid'), true);
  });

  it('completed (unpaid) then async_payment_succeeded: the scan runs once, on the success', async () => {
    await deliver(ev('checkout.session.completed', { payment_status: 'unpaid' }));
    assert.equal(scanCalls.length, 0);
    const res = await deliver(ev('checkout.session.async_payment_succeeded'));
    assert.equal(res.status, 200);
    assert.equal(scanCalls.length, 1);
    assert.equal(scanCalls[0].paid, true);
    assert.deepEqual(ran, ['cs_test_unpaid']);
  });

  it('completed (paid) then async_payment_succeeded for the same session: one run, the claim refuses the second', async () => {
    await deliver(ev('checkout.session.completed'));
    await deliver(ev('checkout.session.async_payment_succeeded'));
    assert.equal(scanCalls.length, 2, 'the second event reached the job, which refused it');
    assert.deepEqual(ran, ['cs_test_unpaid'], 'one scan ran');
  });

  it('async_payment_failed: no scan, and a pending row for the session is marked failed', async () => {
    const res = await deliver(ev('checkout.session.async_payment_failed', { payment_status: 'unpaid' }));
    assert.equal(res.status, 200);
    assert.equal(scanCalls.length, 0);
    const upd = statements.find((s) => s.text.startsWith('UPDATE scans SET status = \'failed\''));
    assert.ok(upd, 'a failed-mark was issued');
    assert.deepEqual(upd.v, ['cs_test_unpaid']);
  });

  // The failed-mark only touches a row still waiting for its payment. Without the
  // status clause a late failure event (Stripe retries, out-of-order delivery) would
  // overwrite a scan that already completed with "failed".
  it('async_payment_failed: the failed-mark is scoped to the session AND to a pending row only', async () => {
    await deliver(ev('checkout.session.async_payment_failed', { payment_status: 'unpaid' }));
    const upd = statements.find((s) => s.text.startsWith('UPDATE scans SET status = \'failed\''));
    assert.ok(upd, 'a failed-mark was issued');
    assert.match(upd.text, /WHERE session_id = \? AND status = 'pending'$/);
  });

  it('control: an unrelated event type still does nothing', async () => {
    const res = await deliver(ev('checkout.session.expired'));
    assert.equal(res.status, 200);
    assert.equal(scanCalls.length + statements.length, 0);
  });
});

describe('runScanJob: the paid flag is real (decidePaidSession is NOT mocked)', () => {
  it('paid: false is refused with decidePaidSession\'s not_paid reason, before any claim', async () => {
    const { installTsRequire } = require('./helpers/route-harness');
    installTsRequire();
    const { runScanJob } = require('../website/app/lib/scan-executor.ts');
    const out = await runScanJob({
      jobId: 'job_1', sessionId: 'cs_x', paymentIntentId: 'pi_1',
      repoUrl: 'https://github.com/acme/widgets', tier: 'scan_fix', paid: false,
    });
    assert.deepEqual(out, { skipped: true, reason: 'not_entitled:not_paid' });
  });
});
