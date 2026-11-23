'use strict';

// The same allow-list rule, three more places a reason reached the grade page:
// the TLS probe's error text, the accessibility summary line, and the iframe fetch refusal.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { probeTls } = require('../website/app/lib/site-grade-probe');
const grade = require('../website/app/lib/site-grade');
const { customerReason } = require('../website/app/lib/not-checked-copy');
const { resolvePageContent } = require('../src/core/page-content-coverage');

const connectFailing = (err) => () => ({
  on(ev, fn) { if (ev === 'error') setImmediate(() => fn(err)); },
  destroy() {},
});

describe('site-grade-probe: the TLS reason carries only a known Node error code', () => {
  it('a known code is kept (control)', async () => {
    const r = await probeTls('https://site.example', { _connect: connectFailing(Object.assign(new Error('x'), { code: 'ECONNRESET' })) });
    assert.equal(r.reason, 'the TLS handshake did not complete (ECONNRESET)');
  });
  it('a message with a host, an address and a secret is "unknown error"; so is an unknown code', async () => {
    for (const err of [
      new Error('getaddrinfo ENOTFOUND db.internal.gatetest.local 10.0.1.1 token=ghp_abcdefghijklmnop'),
      Object.assign(new Error('x'), { code: 'POSTGRES_PASSWORD_hunter2' }),
    ]) {
      const r = await probeTls('https://site.example', { _connect: connectFailing(err) });
      assert.equal(r.reason, 'the TLS handshake did not complete (unknown error)');
    }
  });
});

describe('site-grade: an engine accessibility summary becomes a closed sentence', () => {
  const run = (message) => grade.a11yEvidence({
    livePage: { status: 200, headers: new Headers(), html: '<html></html>' },
    results: [{ module: 'accessibility', status: 'passed', checks: [{ name: 'a11y:live-summary', passed: true, message }] }],
  });
  it('the SPA-shell and non-HTML summaries read as their closed sentences', () => {
    assert.equal(run('Page is a client-rendered SPA shell — no server-rendered content to audit beyond <html lang>').reason, 'this page is built in the browser, so there was no server-rendered content for this check to audit');
    assert.equal(run('https://x.example is an API / GraphQL endpoint, not a content page — landmark and lang checks not applicable').reason, 'this address answers with data, not a web page, so this check does not apply');
  });
  it('a summary carrying anything else is the class sentence; CONTROL: a completed audit is checked', () => {
    assert.equal(run('failed at /opt/gatetest/x.js on db.internal.gatetest.local').reason, customerReason('anything')); // CONTROL for the class sentence below
    assert.equal(run('failed at /opt/gatetest/x.js on db.internal.gatetest.local').reason, 'not available on this scan');
    assert.equal(run('Live accessibility check: 3 issues').checked, true);
  });
});

describe('page-content-coverage: an iframe fetch refusal never repeats the guard\'s own reason', () => {
  it('a guard refusal (the host resolves to a private address) reads "blocked", not the address-bearing reason', async () => {
    const r = await resolvePageContent({ url: 'https://site.example/', status: 200, headers: new Headers(), html: '<html><body><iframe src="/frame.html"></iframe></body></html>' }, { timeoutMs: 2000 });
    assert.equal(r.coverage.inspected, false);
    assert.match(r.coverage.reason, /could not be fetched \((blocked|error)\)$/);
    assert.doesNotMatch(r.coverage.reason, /127\.0\.0\.1|private|loopback/i);
  });
});
