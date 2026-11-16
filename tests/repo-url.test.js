'use strict';

/** The one hosted-repository URL parser (website/app/lib/repo-url.js): exact host, scheme optional. */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { parseHostedRepoUrl, withScheme } = require('../website/app/lib/repo-url.js');

const gh = { host: 'github', owner: 'acme', repo: 'widgets' };

describe('parseHostedRepoUrl', () => {
  it('parses the forms a checkout can store, with or without a scheme', () => {
    for (const u of ['https://github.com/acme/widgets', 'http://github.com/acme/widgets.git', 'github.com/acme/widgets', 'www.github.com/acme/widgets', 'GitHub.com/acme/widgets/', 'github.com/acme/widgets/tree/main']) {
      assert.deepEqual(parseHostedRepoUrl(u), gh, u);
    }
    assert.deepEqual(parseHostedRepoUrl('gluecron.com/acme/widgets'), { ...gh, host: 'gluecron' });
  });

  it('still refuses everything it refused before (other hosts, look-alikes, userinfo, scp form, trailing dot)', () => {
    for (const u of [
      'https://evil.example/acme/widgets', 'github.com.evil.example/acme/widgets', 'https://github.com.evil.example/acme/widgets',
      'evil.example/github.com/acme/widgets', 'https://evil.example/github.com/acme/widgets',
      'git@github.com:acme/widgets', 'git@github.com/acme/widgets', 'user:pw@github.com/acme/widgets',
      'github.com./acme/widgets', 'https://github.com./acme/widgets', '//github.com/acme/widgets', 'github.com\\@evil.example/acme/widgets',
      'ftp://github.com/acme/widgets', 'github.com/acme', 'github.com', '', 'not a url',
    ]) assert.equal(parseHostedRepoUrl(u), null, u);
  });

  it('withScheme is the one helper: prefix https:// only when there is no scheme, null for a non-address', () => {
    assert.equal(withScheme('github.com/a/b'), 'https://github.com/a/b');
    assert.equal(withScheme('http://x.example/a'), 'http://x.example/a');
    assert.equal(withScheme('git@github.com:a/b'), null);
  });
});
