'use strict';

// RFC 9309 semantics, pinned by control pairs: the rule that fires beside the idiom
// that must stay quiet (doctrine #3).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { parseRobots, isAllowed } = require('../src/core/robots-txt');

const allowed = (txt, p, ua = 'GateTest') => isAllowed(parseRobots(txt), ua, p);

describe('robots.txt parser', () => {
  it('Disallow blocks its prefix; a sibling path stays allowed', () => {
    const txt = 'User-agent: *\nDisallow: /login\nDisallow: /settings\n';
    assert.strictEqual(allowed(txt, '/login'), false);
    assert.strictEqual(allowed(txt, '/login?next=/x'), false);
    assert.strictEqual(allowed(txt, '/settings/profile'), false);
    assert.strictEqual(allowed(txt, '/about'), true);
    assert.strictEqual(allowed(txt, '/'), true);
  });

  it('the longest matching rule wins; Allow beats Disallow on a tie', () => {
    const txt = 'User-agent: *\nDisallow: /a\nAllow: /a/public\n';
    assert.strictEqual(allowed(txt, '/a/private'), false);
    assert.strictEqual(allowed(txt, '/a/public/x'), true);
    const tie = 'User-agent: *\nDisallow: /p\nAllow: /p\n';
    assert.strictEqual(allowed(tie, '/p'), true);
    const rev = 'User-agent: *\nAllow: /a/public\nDisallow: /a\n';
    assert.strictEqual(allowed(rev, '/a/public/x'), true);
    assert.strictEqual(allowed(rev, '/a/other'), false);
  });

  it('wildcards: * matches any run, including slashes', () => {
    const txt = 'User-agent: *\nDisallow: /*/settings\nDisallow: /*.pdf\n';
    assert.strictEqual(allowed(txt, '/acme/settings'), false);
    assert.strictEqual(allowed(txt, '/acme/settings/keys'), false);
    assert.strictEqual(allowed(txt, '/files/a.pdf'), false);
    assert.strictEqual(allowed(txt, '/files/a.pdf.html'), false); // no $ anchor: prefix semantics
    assert.strictEqual(allowed(txt, '/acme/profile'), true);
  });

  it('$ anchors the end of the URL', () => {
    const txt = 'User-agent: *\nDisallow: /*.pdf$\n';
    assert.strictEqual(allowed(txt, '/a.pdf'), false);
    assert.strictEqual(allowed(txt, '/a.pdf.html'), true);
    assert.strictEqual(allowed(txt, '/a.pdf?x=1'), true);
  });

  it('regex metacharacters in a pattern are literal', () => {
    const txt = 'User-agent: *\nDisallow: /a.b(c)+\n';
    assert.strictEqual(allowed(txt, '/a.b(c)+'), false);
    assert.strictEqual(allowed(txt, '/aXb(c)+'), true);
  });

  it('an empty Disallow allows everything; no rules allows everything', () => {
    assert.strictEqual(allowed('User-agent: *\nDisallow:\n', '/anything'), true);
    assert.strictEqual(allowed('', '/anything'), true);
    assert.strictEqual(allowed('# only a comment\n', '/anything'), true);
  });

  it('the most specific user-agent group wins; GateTest group beats *', () => {
    const txt = 'User-agent: *\nDisallow: /\n\nUser-agent: gatetest\nDisallow: /private\n';
    assert.strictEqual(allowed(txt, '/public', 'GateTest'), true);
    assert.strictEqual(allowed(txt, '/private', 'GateTest'), false);
    assert.strictEqual(allowed(txt, '/public', 'OtherBot'), false);
  });

  it('consecutive User-agent lines share one group; groups naming one agent merge', () => {
    const txt = 'User-agent: a\nUser-agent: GateTest\nDisallow: /x\n\nUser-agent: gatetest\nDisallow: /y\n';
    assert.strictEqual(allowed(txt, '/x'), false);
    assert.strictEqual(allowed(txt, '/y'), false);
    assert.strictEqual(allowed(txt, '/z'), true);
  });

  it('comments, CRLF, a BOM and unknown fields are tolerated', () => {
    const txt = '\uFEFFUser-agent: * # everyone\r\nCrawl-delay: 10\r\nDisallow: /secret # hidden\r\nSitemap: https://x/sitemap.xml\r\n';
    assert.strictEqual(allowed(txt, '/secret/a'), false);
    assert.strictEqual(allowed(txt, '/open'), true);
  });

  it('accepts a full URL and reduces it to path + query', () => {
    assert.strictEqual(allowed('User-agent: *\nDisallow: /login\n', 'https://x.test/login?r=1'), false);
    assert.strictEqual(allowed('User-agent: *\nDisallow: /login\n', 'https://x.test/'), true);
  });

  it('percent-encoding is normalised on both sides (RFC 9309 2.2.2)', () => {
    assert.strictEqual(allowed('User-agent: *\nDisallow: /~foo\n', '/%7Efoo'), false);
    assert.strictEqual(allowed('User-agent: *\nDisallow: /%7Efoo\n', '/~foo'), false);
    assert.strictEqual(allowed('User-agent: *\nDisallow: /\u00e9\n', '/%C3%A9'), false);
    assert.strictEqual(allowed('User-agent: *\nDisallow: /%c3%a9\n', '/\u00e9'), false);
    assert.strictEqual(allowed('User-agent: *\nDisallow: /%c3%a9\n', '/%C3%A9'), false);
    // controls: a different path stays allowed, and %2F is NOT a slash
    assert.strictEqual(allowed('User-agent: *\nDisallow: /~foo\n', '/%7Ebar'), true);
    assert.strictEqual(allowed('User-agent: *\nDisallow: /a/b\n', '/a%2Fb'), true);
  });

  it('a user-agent line matches the whole product token, not a prefix', () => {
    const txt = 'User-agent: Gate\nDisallow: /\n';
    assert.strictEqual(allowed(txt, '/x', 'GateTest'), true);
    assert.strictEqual(allowed('User-agent: GateTest\nDisallow: /\n', '/x', 'GateTest/1.0 (QA)'), false);
    assert.strictEqual(allowed('User-agent: GATETEST\nDisallow: /\n', '/x', 'gatetest'), false);
  });
});
