'use strict';

/**
 * runScanJob idempotency under the charge-upfront model (2026-05-18).
 *
 * The payment intent is ALWAYS `succeeded` when checkout.session.completed
 * fires, so a `succeeded` intent must not skip the job: the old rule did, and
 * every paid one-time scan logged "skipped: already_processed" and never ran.
 * The job-id stamp is the record that a job was taken.
 *
 * Control pair: unstamped+succeeded RUNS; stamped (same job id) SKIPS;
 * canceled SKIPS; a different job id's stamp does not block this job.
 * "Ran" is observed as the stamp POST to Stripe plus skipped:false. The
 * repo URL is deliberately invalid so runScan returns at once, offline.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsRoute } = require('./helpers/load-ts-route');

const JOB = 'job-abc';
const PI = 'pi_test_1';

/** Fake https module: GET returns the given payment intent, POSTs are recorded. */
function fakeHttps(pi, calls) {
  return {
    request(options, cb) {
      const handlers = {};
      const req = {
        on: (e, f) => { handlers[e] = f; return req; },
        setTimeout() {},
        destroy() {},
        write(b) { req.body = b; },
        end() {
          calls.push({ method: options.method, path: options.path, body: req.body || '' });
          const res = { on(e, f) { if (e === 'data' && options.method === 'GET') f(Buffer.from(JSON.stringify(pi))); if (e === 'end') f(); return res; } };
          cb(res);
        },
      };
      return req;
    },
  };
}

function load(pi, calls) {
  process.env.STRIPE_SECRET_KEY = 'sk_test_x';
  const stub = {};
  return loadTsRoute('app/lib/scan-executor.ts', {
    https: { default: fakeHttps(pi, calls), ...fakeHttps(pi, calls) },
    './db': { getDb: () => { throw new Error('no db'); } },
    './gluecron-client': {},
    './scan-modules': { TIERS: { quick: {} } },
    './scan-engine-dispatch': { CLI_ENGINE_TIERS: new Set() },
    './changed-lines': stub,
    './scan-queue-store': { HOSTED_SCAN_BUDGET_MS: 1000 },
  });
}

async function run(pi) {
  const calls = [];
  const { runScanJob } = load(pi, calls);
  const out = await runScanJob({ jobId: JOB, paymentIntentId: PI, repoUrl: 'not-a-repo-url', tier: 'quick' });
  const stamped = calls.some((c) => c.method === 'POST' && c.body.includes(`metadata%5Bscan_job_id%5D=${JOB}`));
  return { out, stamped };
}

describe('runScanJob idempotency (charge-upfront)', () => {
  let saved;
  beforeEach(() => { saved = process.env.STRIPE_SECRET_KEY; });
  afterEach(() => { if (saved === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = saved; });

  it('REGRESSION: a succeeded payment intent with no job stamp RUNS the scan', async () => {
    const { out, stamped } = await run({ status: 'succeeded', metadata: {} });
    assert.equal(out.skipped, false);
    assert.ok(stamped, 'the job id was stamped before the scan ran');
  });

  it('a payment intent already stamped with this job id is skipped, nothing re-stamped', async () => {
    const { out, stamped } = await run({ status: 'succeeded', metadata: { scan_job_id: JOB } });
    assert.equal(out.skipped, true);
    assert.equal(out.reason, 'already_processed');
    assert.equal(stamped, false);
  });

  it('control: a canceled payment intent is still skipped', async () => {
    const { out } = await run({ status: 'canceled', metadata: {} });
    assert.equal(out.skipped, true);
    assert.equal(out.reason, 'already_processed');
  });

  it('control: another job id on the intent does not block this job', async () => {
    const { out } = await run({ status: 'succeeded', metadata: { scan_job_id: 'other' } });
    assert.equal(out.skipped, false);
  });
});
