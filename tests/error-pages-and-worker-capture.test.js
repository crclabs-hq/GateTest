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
const { captureWorkerError, safeMessage } = require(path.join(APP, 'lib', 'worker-capture.js'));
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

  test('DSN set: sends a fresh error, redacted, no path, no url, no stack frames of ours', () => {
    calls.length = 0;
    const err = new Error(`failed ${secret} at /home/deploy/repos/acme/app/src/x.js via https://x:tok@github.com/acme/app.git`);
    const r = captureWorkerError(err, 'scan-worker:loop', { env: { SENTRY_DSN: 'https://k@o.example/1' }, sentry });
    assert.equal(r.state, 'sent');
    assert.equal(calls.length, 1);
    const sent = calls[0].e;
    assert.notEqual(sent, err, 'the original error object is never sent');
    const blob = `${sent.message}\n${sent.stack}`;
    assert.ok(!blob.includes(secret), 'token removed');
    assert.ok(!blob.includes('/home/deploy'), 'path removed');
    assert.ok(!blob.includes('github.com/acme'), 'repo url removed');
    assert.deepEqual(calls[0].o, { tags: { where: 'scan-worker:loop' } });
  });

  test('control: plain prose survives redaction', () => {
    assert.equal(safeMessage(new Error('scan child wrote an unreadable answer')), 'scan child wrote an unreadable answer');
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
