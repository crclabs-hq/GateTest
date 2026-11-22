'use strict';
/**
 * The /playground scan box judges the pasted address with the one repository-URL
 * parser (lib/repo-url.js) before any network work: a URL with spaces, an
 * over-long one, or one with userinfo is a clear "bad-url", not a request sent
 * and answered by an unrelated error (a rate-limit sentence, in the 2026-11-23 comb).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseHostedRepoUrl } = require('../website/app/lib/repo-url');

const page = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'playground', 'page.tsx'), 'utf8');
const accepts = (u) => { const p = parseHostedRepoUrl(u.trim().replace(/\.git$/, '')); return Boolean(p) && p.host === 'github'; };

describe('playground URL validation', () => {
  it('control: ordinary repository URLs are accepted', () => {
    for (const u of ['https://github.com/owner/repo', 'github.com/owner/repo.git', 'https://github.com/owner/repo/tree/main']) assert.equal(accepts(u), true, u);
  });
  it('spaces, over-long input, userinfo and other hosts are refused', () => {
    for (const u of ['https://github.com/my owner/my repo', 'https://github.com/' + 'a'.repeat(400) + '/repo', 'https://github.com/' + 'a'.repeat(120) + '/repo',
      'https://x@github.com/o/r', 'https://example.com/o/r', 'not a url']) assert.equal(accepts(u), false, u.slice(0, 60));
  });
  it('the page uses that parser, not its own regular expression', () => {
    assert.match(page, /parseHostedRepoUrl\(cleanUrl\)/);
    assert.doesNotMatch(page, /github\\\.com\\\/\[\^\/\]\+/);
  });
});
