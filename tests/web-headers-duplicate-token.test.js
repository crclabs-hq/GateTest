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

// Review round 1 (items 1 to 8).
describe('review round 1: fires', () => {
  it('2: differently-cased keys on a plain object are separate lines', () => {
    assert.equal(dups({ 'X-Frame-Options': 'DENY', 'x-frame-options': 'SAMEORIGIN' })[0].severity, 'error');
    assert.equal(dups({ 'Access-Control-Allow-Origin': 'https://a.example', 'access-control-allow-origin': 'https://b.example' })[0].severity, 'error');
    assert.equal(dups({ 'Strict-Transport-Security': 'max-age=1', 'strict-transport-security': 'max-age=2' }).length, 1);
  });
  it('3: an array element that itself holds a list is split', () => {
    assert.equal(dups({ 'x-frame-options': ['DENY, SAMEORIGIN'] })[0].severity, 'error');
    assert.equal(dups({ 'access-control-allow-origin': ['*,*'] })[0].severity, 'error');
  });
  it('4: ALLOW-FROM uri then a real second value', () => {
    assert.equal(dups({ 'x-frame-options': 'ALLOW-FROM https://a.example, DENY' })[0].severity, 'error');
  });
  it('6: adjacent or whole-value repeats in Referrer-Policy; separate lines', () => {
    assert.equal(dups({ 'referrer-policy': 'origin, no-referrer, no-referrer' }).length, 1);
    const [f] = dups({ 'referrer-policy': ['no-referrer', 'origin'] });
    assert.match(f.message, /separate header lines; browsers combine them and the last recognised policy wins/);
  });
  it('1: wording is true', () => {
    const [d] = dups({ 'x-frame-options': 'DENY, SAMEORIGIN' });
    assert.match(d.message, /treat conflicting values as DENY, so the page cannot be framed even by the sites you meant to allow/);
    assert.doesNotMatch(d.message, /leave the page frameable/);
    const [s] = dups({ 'x-frame-options': 'DENY, DENY' });
    assert.equal(s.severity, 'warning');
    assert.doesNotMatch(s.message, /frameable|cannot be framed/);
  });
  it('7: nosniff first value not nosniff says protection is off; HSTS wording by shape', () => {
    assert.match(dups({ 'x-content-type-options': 'foo, nosniff' })[0].message, /protection is off/);
    assert.match(dups({ 'strict-transport-security': ['max-age=1', 'max-age=2'] })[0].message, /only the first policy counts/i);
    assert.match(dups({ 'strict-transport-security': 'max-age=1, max-age=2' })[0].message, /invalid as a whole and ignored/);
    assert.match(dups({ 'content-type': 'text/html, text/plain' })[0].message, /last parseable value/);
    assert.match(dups({ 'x-xss-protection': '1, 1' })[0].message, /ignore the header/);
  });
});

describe('review round 1: quiet', () => {
  const quiet = (h) => assert.deepEqual(dups(h), []);
  it('4: comma inside the ALLOW-FROM uri', () => quiet({ 'x-frame-options': 'ALLOW-FROM https://a.example/x,y' }));
  it('5: comma inside a report url parameter', () => {
    quiet({ 'x-xss-protection': '1; mode=block; report=https://a.example/r?x=1,2' });
    quiet({ 'x-xss-protection': '1; mode=block; report=https://a.example/r?x=1,0' });
    quiet({ 'cross-origin-opener-policy': 'same-origin; report-to=https://a.example/r?a=1,same-origin' });
  });
  it('6: a repeat separated by other tokens is a legal fallback list', () => quiet({ 'referrer-policy': 'no-referrer, origin, no-referrer' }));
  it('6: different tokens on one line never fire', () => quiet({ 'referrer-policy': 'origin, no-referrer' }));
  it('8: null and empty array parts are dropped and never printed', () => {
    quiet({ 'x-content-type-options': [null, 'nosniff'] });
    quiet({ 'x-content-type-options': [undefined, ''] });
    const [f] = dups({ 'x-content-type-options': [null, 'nosniff', undefined, 'nosniff'] });
    assert.doesNotMatch(f.message, /null|undefined/);
  });
  it('space-separated doubles are out of scope', () => quiet({ 'x-frame-options': 'DENY SAMEORIGIN' }));
});
