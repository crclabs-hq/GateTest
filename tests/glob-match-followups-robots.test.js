'use strict';

// DOS-GLOB-2 seam 2: robots.txt fails CLOSED on what it cannot evaluate. A normal
// robots.txt behaves exactly as on fix/glob-match-linear (a pinned table of 154
// decisions computed from that branch's functions), an over-cap wildcard Disallow
// blocks the URL with a machine-readable reason, an over-cap Allow stays ignored.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { parseRobots, isAllowed } = require('../src/core/robots-txt');
const { createPolicy } = require('../src/modules/live-crawler-politeness');

const TXT = ["User-agent: *\nDisallow: /login\nDisallow: /settings\nAllow: /settings/public\nDisallow: /*.pdf$\nDisallow: /*/private\nDisallow: /a*b*c\nDisallow: /tmp/\nDisallow: /Case\nDisallow: /~user\nDisallow: /%7Eother\nDisallow: /caf%C3%A9\nDisallow: /q?*secret=\nDisallow:\n","User-agent: GateTest\nDisallow: /gt-only\nAllow: /gt-only/ok\n\nUser-agent: *\nDisallow: /\n","User-agent: Gate\nDisallow: /x\n\nUser-agent: *\nAllow: /\n"];
// [text index, user agent, path, allowed (1) / not (0)]
const ROWS = [[0,"GateTest","/",1],[0,"GateTest","/login",0],[0,"GateTest","/login/x",0],[0,"GateTest","/loginx",0],[0,"GateTest","/settings",0],[0,"GateTest","/settings/public/a",1],[0,"GateTest","/settings/pub",0],[0,"GateTest","/a.pdf",0],[0,"GateTest","/dir/a.pdf",0],[0,"GateTest","/a.pdf.html",1],[0,"GateTest","/a.pdf?x=1",1],[0,"GateTest","/team/private",0],[0,"GateTest","/team/private/x",0],[0,"GateTest","/privateer",1],[0,"GateTest","/axbxc",0],[0,"GateTest","/abc",0],[0,"GateTest","/a/b/c/d",0],[0,"GateTest","/tmp/",0],[0,"GateTest","/tmp",1],[0,"GateTest","/tmp/x",0],[0,"GateTest","/case",1],[0,"GateTest","/Case",0],[0,"GateTest","/CASE/x",1],[0,"GateTest","/~user/x",0],[0,"GateTest","/%7Euser/x",0],[0,"GateTest","/~other",0],[0,"GateTest","/%7eother",0],[0,"GateTest","/café",0],[0,"GateTest","/caf%C3%A9",0],[0,"GateTest","/caf%c3%a9/x",0],[0,"GateTest","/q?a=1&secret=2",0],[0,"GateTest","/q?a=1",1],[0,"GateTest","/q",1],[0,"GateTest","/gt-only",1],[0,"GateTest","/gt-only/ok/x",1],[0,"GateTest","/gt-only/no",1],[0,"GateTest","/about",1],[0,"GateTest","/x",1],[0,"GateTest","/x/y",1],[0,"GateTest","/%2Flogin",1],[0,"GateTest","/lo gin",1],[0,"GateTest","/a%2Bb",1],[0,"OtherBot","/login/x",0],[0,"OtherBot","/settings/public/a",1],[0,"OtherBot","/dir/a.pdf",0],[0,"OtherBot","/team/private",0],[0,"OtherBot","/axbxc",0],[0,"OtherBot","/tmp/",0],[0,"OtherBot","/case",1],[0,"OtherBot","/~user/x",0],[0,"OtherBot","/%7eother",0],[0,"OtherBot","/caf%c3%a9/x",0],[0,"OtherBot","/q",1],[0,"OtherBot","/gt-only/no",1],[0,"OtherBot","/x/y",1],[0,"OtherBot","/a%2Bb",1],[0,"Gate","/login",0],[0,"Gate","/settings",0],[0,"Gate","/a.pdf",0],[0,"Gate","/a.pdf?x=1",1],[0,"Gate","/privateer",1],[0,"Gate","/a/b/c/d",0],[0,"Gate","/tmp/x",0],[0,"Gate","/CASE/x",1],[0,"Gate","/~other",0],[0,"Gate","/caf%C3%A9",0],[0,"Gate","/q?a=1",1],[0,"Gate","/gt-only/ok/x",1],[0,"Gate","/x",1],[0,"Gate","/lo gin",1],[1,"GateTest","/login/x",1],[1,"GateTest","/settings/public/a",1],[1,"GateTest","/dir/a.pdf",1],[1,"GateTest","/team/private",1],[1,"GateTest","/axbxc",1],[1,"GateTest","/tmp/",1],[1,"GateTest","/case",1],[1,"GateTest","/~user/x",1],[1,"GateTest","/%7eother",1],[1,"GateTest","/caf%c3%a9/x",1],[1,"GateTest","/q",1],[1,"GateTest","/gt-only/no",0],[1,"GateTest","/x/y",1],[1,"GateTest","/a%2Bb",1],[1,"OtherBot","/login",0],[1,"OtherBot","/settings",0],[1,"OtherBot","/a.pdf",0],[1,"OtherBot","/a.pdf?x=1",0],[1,"OtherBot","/privateer",0],[1,"OtherBot","/a/b/c/d",0],[1,"OtherBot","/tmp/x",0],[1,"OtherBot","/CASE/x",0],[1,"OtherBot","/~other",0],[1,"OtherBot","/caf%C3%A9",0],[1,"OtherBot","/q?a=1",0],[1,"OtherBot","/gt-only/ok/x",0],[1,"OtherBot","/x",0],[1,"OtherBot","/lo gin",0],[1,"Gate","/",0],[1,"Gate","/loginx",0],[1,"Gate","/settings/pub",0],[1,"Gate","/a.pdf.html",0],[1,"Gate","/team/private/x",0],[1,"Gate","/abc",0],[1,"Gate","/tmp",0],[1,"Gate","/Case",0],[1,"Gate","/%7Euser/x",0],[1,"Gate","/café",0],[1,"Gate","/q?a=1&secret=2",0],[1,"Gate","/gt-only",0],[1,"Gate","/about",0],[1,"Gate","/%2Flogin",0],[2,"GateTest","/login",1],[2,"GateTest","/settings",1],[2,"GateTest","/a.pdf",1],[2,"GateTest","/a.pdf?x=1",1],[2,"GateTest","/privateer",1],[2,"GateTest","/a/b/c/d",1],[2,"GateTest","/tmp/x",1],[2,"GateTest","/CASE/x",1],[2,"GateTest","/~other",1],[2,"GateTest","/caf%C3%A9",1],[2,"GateTest","/q?a=1",1],[2,"GateTest","/gt-only/ok/x",1],[2,"GateTest","/x",1],[2,"GateTest","/lo gin",1],[2,"OtherBot","/",1],[2,"OtherBot","/loginx",1],[2,"OtherBot","/settings/pub",1],[2,"OtherBot","/a.pdf.html",1],[2,"OtherBot","/team/private/x",1],[2,"OtherBot","/abc",1],[2,"OtherBot","/tmp",1],[2,"OtherBot","/Case",1],[2,"OtherBot","/%7Euser/x",1],[2,"OtherBot","/café",1],[2,"OtherBot","/q?a=1&secret=2",1],[2,"OtherBot","/gt-only",1],[2,"OtherBot","/about",1],[2,"OtherBot","/%2Flogin",1],[2,"Gate","/login/x",1],[2,"Gate","/settings/public/a",1],[2,"Gate","/dir/a.pdf",1],[2,"Gate","/team/private",1],[2,"Gate","/axbxc",1],[2,"Gate","/tmp/",1],[2,"Gate","/case",1],[2,"Gate","/~user/x",1],[2,"Gate","/%7eother",1],[2,"Gate","/caf%c3%a9/x",1],[2,"Gate","/q",1],[2,"Gate","/gt-only/no",1],[2,"Gate","/x/y",0],[2,"Gate","/a%2Bb",1]];

describe('robots: ordinary files decide exactly as before', () => {
  it('matches the pinned table of decisions (longest match, $, mid-pattern *, empty Disallow, percent-encoding, case, query)', () => {
    const parsed = TXT.map(parseRobots);
    let allowedN = 0;
    for (const [ti, ua, p, want] of ROWS) {
      const b = { steps: 0, capped: false, reason: null };
      assert.equal(isAllowed(parsed[ti], ua, p, b) ? 1 : 0, want, `${ti} ${ua} ${p}`);
      assert.equal(b.reason, null, `no reason on an ordinary decision: ${ua} ${p}`);
      allowedN += want;
    }
    assert.ok(ROWS.length >= 60);
    assert.ok(allowedN > 20 && ROWS.length - allowedN > 20, `both outcomes exercised: ${allowedN} allowed of ${ROWS.length}`);
  });
});

const longRule = (n) => '/' + 'a*'.repeat(n) + 'b';

describe('robots: over-cap rules fail closed', () => {
  it('an over-cap wildcard Disallow blocks every path of its group, with reason rule-too-long', () => {
    const parsed = parseRobots(`User-agent: *\nDisallow: ${longRule(600)}\n`);
    for (const p of ['/', '/about', '/aaab', '/x/y?z=1']) {
      const b = { steps: 0, capped: false, reason: null };
      assert.equal(isAllowed(parsed, 'GateTest', p, b), false, p);
      assert.equal(b.reason, 'rule-too-long');
      assert.equal(b.capped, true);
    }
  });
  it('other groups are untouched', () => {
    const parsed = parseRobots(`User-agent: Other\nDisallow: ${longRule(600)}\n\nUser-agent: *\nDisallow: /nope\n`);
    assert.equal(isAllowed(parsed, 'GateTest', '/about'), true);
    assert.equal(isAllowed(parsed, 'GateTest', '/nope'), false);
    assert.equal(isAllowed(parsed, 'Other', '/about'), false);
  });
  it('an over-cap Allow is ignored (control): it neither allows nor blocks', () => {
    const parsed = parseRobots(`User-agent: *\nDisallow: /private\nAllow: ${longRule(600)}\n`);
    const b = { steps: 0, capped: false, reason: null };
    assert.equal(isAllowed(parsed, 'GateTest', '/private/x', b), false);
    assert.equal(b.reason, null);
    assert.equal(isAllowed(parsed, 'GateTest', '/public', { steps: 0, capped: false, reason: null }), true);
  });
  it('a path over 8,192 characters against a wildcard Disallow is blocked with reason path-too-long (anchored or not)', () => {
    const huge = '/a/' + 'b'.repeat(9000);
    for (const rule of ['/a/*', '/a/*$', '/*/zz']) {
      const b = { steps: 0, capped: false, reason: null };
      assert.equal(isAllowed(parseRobots(`User-agent: *\nDisallow: ${rule}\n`), 'GateTest', huge, b), false, rule);
      assert.equal(b.reason, 'path-too-long');
    }
  });
  it('control: an over-long path with only non-wildcard rules is evaluated normally, at any length', () => {
    const huge = '/open/' + 'b'.repeat(20000);
    const parsed = parseRobots('User-agent: *\nDisallow: /closed\nDisallow: /open/bbb\n');
    const b = { steps: 0, capped: false, reason: null };
    assert.equal(isAllowed(parsed, 'GateTest', huge, b), false);
    assert.equal(b.reason, null);
    assert.equal(isAllowed(parsed, 'GateTest', '/ok/' + 'b'.repeat(20000), b), true);
    assert.equal(b.reason, null);
  });
  it('control: an over-long path against an unrelated short wildcard Allow only is not blocked by it', () => {
    const parsed = parseRobots('User-agent: *\nAllow: /a/*\n');
    assert.equal(isAllowed(parsed, 'GateTest', '/a/' + 'b'.repeat(9000), { steps: 0, capped: false, reason: null }), true);
  });
});

describe('crawler politeness records the reason', () => {
  const base = 'https://example.test';
  it('an unevaluable rule: not fetched, recorded with the reason, counted as a robots skip', () => {
    const policy = createPolicy({ baseUrl: base, robots: parseRobots(`User-agent: *\nDisallow: ${longRule(600)}\n`) });
    const r = policy.check(base + '/about');
    assert.deepEqual(r, { reason: 'robots' });
    assert.equal(policy.robotsSkipped.length, 1);
    assert.equal(policy.robotsSkipped[0].reason, 'rule-too-long');
    assert.equal(policy.summary().robotsSkippedPages, 1);
  });
  it('a too-long URL path: recorded as path-too-long', () => {
    const policy = createPolicy({ baseUrl: base, robots: parseRobots('User-agent: *\nDisallow: /a/*\n') });
    assert.deepEqual(policy.check(base + '/a/' + 'b'.repeat(9000)), { reason: 'robots' });
    assert.equal(policy.robotsSkipped[0].reason, 'path-too-long');
  });
  it('control: an ordinary Disallow is still reason robots-disallow, and an allowed URL is fetched', () => {
    const policy = createPolicy({ baseUrl: base, robots: parseRobots('User-agent: *\nDisallow: /login\n') });
    assert.deepEqual(policy.check(base + '/login'), { reason: 'robots' });
    assert.equal(policy.robotsSkipped[0].reason, 'robots-disallow');
    assert.equal(policy.check(base + '/about'), null);
  });
});
