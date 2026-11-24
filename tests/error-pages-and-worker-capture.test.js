'use strict';
/**
 * Error pages carry the support contact (imported, never literal), error.tsx exists and reports, and the
 * scan worker's caught failures reach Sentry only when a DSN is set, only after redaction.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const APP = path.join(__dirname, '..', 'website', 'app');
const read = (p) => fs.readFileSync(path.join(APP, p), 'utf8');
const { captureWorkerError, sanitisedError } = require(path.join(APP, 'lib', 'worker-capture.js'));
const { IMPORTANT, REQUIRED, OPTIONAL } = require(path.join(APP, 'lib', 'env-catalogue.js'));

describe('error pages', () => {
  for (const f of ['not-found.tsx', 'error.tsx', 'global-error.tsx']) {
    test(`${f} imports SUPPORT_EMAIL and never writes the address`, () => {
      const src = read(f);
      assert.match(src, /import \{ SUPPORT_EMAIL \} from "@\/app\/lib\/site-url"/);
      assert.match(src, /\{SUPPORT_EMAIL\}/);
      assert.doesNotMatch(src, /[\w.+-]+@gatetest\.(io|ai)/, 'a literal address is a second definition');
    });
    test(`${f} offers the free scan and the status page`, () => {
      const src = read(f);
      assert.match(src, /href="\/playground"/);
      assert.match(src, /href="\/status"/);
    });
  }

  test('error.tsx is a client boundary that reports and offers reset, and never prints the message or stack', () => {
    const src = read('error.tsx');
    assert.match(src, /^"use client"/);
    assert.match(src, /Sentry\.captureException\(error\)/);
    assert.match(src, /reset\(\)/);
    assert.match(src, /error\.digest/);
    assert.doesNotMatch(src, /\{error\.(message|stack)\}|error\.(message|stack)\s*[,)}]/);
  });
  test('control: global-error.tsx still reports', () => {
    assert.match(read('global-error.tsx'), /Sentry\.captureException\(error\)/);
  });
});

describe('worker capture', () => {
  const calls = [];
  const sentry = { captureException: (e, o) => calls.push({ e, o }) };
  const secret = 'sk_live_' + 'abcdefghijklmnop1234567890';

  test('no DSN: does nothing and says not_checked', () => {
    calls.length = 0;
    const r = captureWorkerError(new Error('boom'), 'x', { env: {}, sentry });
    assert.equal(r.state, 'not_checked');
    assert.equal(calls.length, 0);
  });

  const LEAKS = [
    ['JSON.parse quote', () => { try { JSON.parse('Acme payroll export'); } catch (e) { return e; } }, ['Acme', 'payro']],
    ['regex source', () => { try { return new RegExp('customer-secret-pattern('); } catch (e) { return e; } }, ['customer-secret-pattern']],
    ['owner/repo', () => new Error('acme-corp/payroll-system not accessible'), ['acme-corp', 'payroll-system']],
    ['relative path', () => new Error('ENOENT payroll/clients.csv and src/payments/stripe-secret.js'), ['payroll', 'clients.csv', 'stripe-secret']],
    ['token', () => new Error('failed ' + secret), ['sk_live_']],
  ];
  for (const [label, make, words] of LEAKS) {
    test(`DSN set: ${label} never appears in the payload`, () => {
      calls.length = 0;
      const err = make();
      err.stack = 'at /home/deploy/repos/acme/app/src/x.js';
      const r = captureWorkerError(err, 'scan-worker:loop', { env: { SENTRY_DSN: 'https://k@o.example/1' }, sentry });
      assert.equal(r.state, 'sent');
      assert.equal(calls.length, 1);
      assert.notEqual(calls[0].e, err);
      const blob = JSON.stringify([calls[0].e.message, calls[0].e.stack, calls[0].e.name, calls[0].o]);
      for (const w of words) assert.ok(!blob.includes(w), `${label}: "${w}" leaked into ${blob}`);
      assert.ok(!blob.includes('/home/deploy'));
    });
  }

  test('control: an allow-listed class and code and the place are sent, nothing else', () => {
    const err = Object.assign(new TypeError('private words here'), { code: 'ERR_INVALID_ARG_TYPE' });
    const e = sanitisedError(err, 'engine-thread');
    assert.equal(e.name, 'TypeError');
    assert.equal(e.message, 'worker failure: TypeError ERR_INVALID_ARG_TYPE in engine-thread');
  });
  test('a name or code outside the allow-list is not sent', () => {
    const err = Object.assign(new Error('x'), { name: 'AcmePayrollError', code: 'payroll/clients.csv' });
    assert.equal(sanitisedError(err, 'w').message, 'worker failure: Error in w');
  });

  test('a throwing SDK never reaches the caller', () => {
    const r = captureWorkerError(new Error('x'), 'w', { env: { SENTRY_DSN: 'd' }, sentry: { captureException() { throw new Error('down'); } } });
    assert.equal(r.state, 'not_checked');
  });

  test('every worker path calls the helper', () => {
    for (const f of ['lib/scan-worker-process.js', 'lib/engine-thread.js', 'api/scan/worker/tick/route.ts', 'api/scan/worker/running/route.ts']) {
      assert.match(read(f), /captureWorkerError\(/, f);
    }
  });
});

describe('SENTRY_DSN is visible in /api/status', () => {
  test('listed as recommended (important) and in no other tier', () => {
    assert.ok(IMPORTANT.some((v) => v.name === 'SENTRY_DSN'));
    assert.ok(!REQUIRED.some((v) => v.name === 'SENTRY_DSN'));
    assert.ok(!OPTIONAL.includes('SENTRY_DSN'));
  });
});
