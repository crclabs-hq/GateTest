'use strict';
// Customer-readiness surfaces, each with a control pair (Doctrine #3).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
const code = (r) => read(r).replace(/\/\/.*$/gm, '').replace(/^\s*#.*$/gm, '');

describe('robots.ts', () => {
  it('control: it still advertises the sitemap and the crawl rules', () => {
    const s = code('website/app/robots.ts');
    assert.match(s, /sitemap:\s*siteUrl\(/);
    assert.match(s, /disallow/);
  });
  it('does not emit a Host field (non-standard; was a full URL with a scheme)', () => {
    assert.doesNotMatch(code('website/app/robots.ts'), /\bhost\s*:/);
  });
});

describe('sitemap.ts', () => {
  it('control: it still lists pages with a change frequency and priority', () => {
    assert.match(code('website/app/sitemap.ts'), /changeFrequency/);
  });
  it('carries no lastModified: the build time is not the date a page changed', () => {
    assert.doesNotMatch(code('website/app/sitemap.ts'), /lastModified|new Date\(/);
  });
});

describe('CSP connect-src', () => {
  const csp = read('website/app/lib/csp.js');
  const line = csp.split('\n').find((l) => l.includes('connect-src')) || '';
  it('control: the hosts the browser really calls stay', () => {
    assert.match(line, /https:\/\/api\.stripe\.com/);
  });
  it('does not allow api.anthropic.com: model calls are server-side', () => {
    assert.doesNotMatch(line, /anthropic/);
  });
});

describe('Caddy front door', () => {
  const c = code('infra/caddy/Caddyfile');
  it('control: still strips Server', () => assert.match(c, /^\s*-Server$/m));
  it('strips Via on the response and from the upstream', () => {
    assert.match(c, /^\s*-Via$/m);
    assert.match(c, /header_down -Via/);
  });
});

describe('README', () => {
  it('control: other badges remain', () => assert.match(read('README.md'), /npm\/v\/@gatetest\/cli/));
  it('does not carry a GateTest score badge that can only say "needs account scan"', () => {
    assert.doesNotMatch(read('README.md'), /gatetest\.io\/badge\/crclabs-hq\/GateTest/);
  });
});
