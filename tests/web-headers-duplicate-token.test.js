'use strict';

// live-duplicate-header-value (issue 21430, scanner item): a single-value
// response header that arrives as one token repeated or two values joined.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { liveHeaderChecks } = require('../src/modules/web-headers');

const ID = 'live-duplicate-header-value';
const dups = (h) => liveHeaderChecks(h).filter((f) => f.id === ID);

describe('live-duplicate-header-value fires', () => {
  it('nosniff, nosniff: one warning, no contradictory missing-nosniff', () => {
    const all = liveHeaderChecks({ 'X-Content-Type-Options': 'nosniff, nosniff' });
    assert.equal(all.filter((f) => f.id === ID).length, 1);
    assert.equal(all[all.findIndex((f) => f.id === ID)].severity, 'warning');
    assert.match(all.find((f) => f.id === ID).message, /set twice with the same value \(`nosniff, nosniff`\): two layers both add it/);
    assert.equal(all.some((f) => f.id === 'live-missing-nosniff'), false);
  });
  it('DENY, SAMEORIGIN is an error and says it differs', () => {
    const [f] = dups({ 'x-frame-options': 'DENY, SAMEORIGIN' });
    assert.equal(f.severity, 'error');
    assert.match(f.message, /different values \(`DENY, SAMEORIGIN`\): which one applies depends on the client/);
  });
  it('identical x-frame-options repeat is only a warning', () => {
    assert.equal(dups({ 'x-frame-options': 'DENY, DENY' })[0].severity, 'warning');
  });
  it('ACAO with two origins and with *, * are errors', () => {
    assert.equal(dups({ 'access-control-allow-origin': 'https://a.example, https://b.example' })[0].severity, 'error');
    assert.equal(dups({ 'access-control-allow-origin': '*, *' })[0].severity, 'error');
  });
  it('Referrer-Policy exact repeated token says repeated token', () => {
    const [f] = dups({ 'referrer-policy': 'no-referrer, no-referrer' });
    assert.equal(f.severity, 'warning');
    assert.match(f.message, /repeated token/);
    assert.doesNotMatch(f.message, /set twice/);
  });
  it('two HSTS policies', () => {
    const [f] = dups({ 'strict-transport-security': 'max-age=63072000; includeSubDomains, max-age=31536000' });
    assert.equal(f.severity, 'warning');
    assert.match(f.message, /different values/);
  });
  it('array value from a plain object (Node http) counts as duplicates', () => {
    const [f] = dups({ 'x-content-type-options': ['nosniff', 'nosniff'] });
    assert.ok(f);
    assert.match(f.message, /same value/);
  });
  it('mixed case and extra spaces', () => {
    const [f] = dups({ 'X-CONTENT-TYPE-OPTIONS': 'nosniff ,  NOSNIFF' });
    assert.match(f.message, /same value/);
  });
  it('works through a WHATWG Headers object (fetch joins lines with ", ")', () => {
    const h = new Headers();
    h.append('x-frame-options', 'DENY');
    h.append('x-frame-options', 'SAMEORIGIN');
    assert.equal(dups(h)[0].severity, 'error');
  });
  it('one finding per header', () => {
    const f = dups({ 'x-frame-options': 'DENY, DENY', 'x-content-type-options': 'nosniff, nosniff' });
    assert.equal(f.length, 2);
  });
});

describe('live-duplicate-header-value stays quiet', () => {
  const quiet = (h) => assert.deepEqual(dups(h), []);
  it('single nosniff', () => quiet({ 'x-content-type-options': 'nosniff' }));
  it('Referrer-Policy fallback list', () => quiet({ 'referrer-policy': 'no-referrer, strict-origin-when-cross-origin' }));
  it('HSTS with directives only', () => quiet({ 'strict-transport-security': 'max-age=31536000; includeSubDomains; preload' }));
  it('Content-Type with a comma inside a quoted boundary', () => quiet({ 'content-type': 'multipart/form-data; boundary="a,b"' }));
  it('Vary', () => quiet({ vary: 'Accept, Accept-Encoding' }));
  it('Cache-Control', () => quiet({ 'cache-control': 'no-cache, no-store' }));
  it('two CSP policies', () => quiet({ 'content-security-policy': "default-src 'self', script-src 'none'" }));
  it('empty and missing headers', () => {
    quiet({ 'x-content-type-options': '' });
    quiet({});
    quiet(null);
  });
  it('missing nosniff is still the existing rule', () => {
    assert.ok(liveHeaderChecks({}).some((f) => f.id === 'live-missing-nosniff'));
  });
});
