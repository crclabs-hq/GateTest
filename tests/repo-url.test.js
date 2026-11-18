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

// Rename part 1 (GT-F.204) on top of the exact-host parser: merjax.com is the same host as
// gluecron.com, by exact hostname only; the loose `(?:merjax|gluecron)\.com/...` pattern is gone.
describe('parseHostedRepoUrl: merjax.com is the git host, by exact hostname', () => {
  const glc = { host: 'gluecron', owner: 'acme', repo: 'widgets' };
  it('parses merjax.com and www.merjax.com like gluecron.com', () => {
    for (const u of ['https://merjax.com/acme/widgets', 'merjax.com/acme/widgets.git', 'www.merjax.com/acme/widgets', 'MERJAX.com/acme/widgets/']) {
      assert.deepEqual(parseHostedRepoUrl(u), glc, u);
    }
  });
  it('refuses look-alikes, a host inside a path, userinfo, a port and a subdomain', () => {
    for (const u of [
      'merjax.com.evil.example/acme/widgets', 'https://evil.example/merjax.com/acme/widgets', 'evilmerjax.com/acme/widgets',
      'https://merjax.com@evil.example/acme/widgets', 'https://x@merjax.com/acme/widgets', 'merjax.com:8443/acme/widgets',
      'api.merjax.com/acme/widgets', 'merjax.com./acme/widgets', 'merjax.com/acme',
    ]) assert.equal(parseHostedRepoUrl(u), null, u);
  });
  it('a paid binding on either git-host domain matches a git-host URL; github.com only matches github', () => {
    const { boundHostMatches } = require('../website/app/lib/repo-url.js');
    assert.equal(boundHostMatches('gluecron', 'merjax.com'), true);
    assert.equal(boundHostMatches('gluecron', 'gluecron.com'), true);
    assert.equal(boundHostMatches('gluecron', 'github.com'), false);
    assert.equal(boundHostMatches('gluecron', 'api.merjax.com'), false);
    assert.equal(boundHostMatches('github', 'github.com'), true);
    assert.equal(boundHostMatches('github', 'merjax.com'), false);
  });
  it('no route or executor matches a repo URL with the loose host pattern', () => {
    const fs = require('fs');
    const path = require('path');
    const root = path.join(__dirname, '..', 'website', 'app');
    for (const rel of ['api/checkout/route.ts', 'api/scan/fix/route.ts', 'api/scan/preview/route.ts', 'api/scan/run/route.ts', 'lib/scan-executor.ts', 'lib/git-host-config.js']) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      // A GitHub or git-host repo URL is read only by parseHostedRepoUrl: no regex over it, no substring
      // test of it. (GitLab is a third host with its own exact reader, GITLAB_URL_RE, on main.)
      assert.doesNotMatch(src, /GIT_HOST_REPO_URL_RE|[rR]epoUrl\s*\??\.\s*match\s*\((?!GITLAB_URL_RE\))|[rR]epoUrl(?:\s*\?\?\s*"")?\)?\s*\.\s*includes\s*\(/, rel);
    }
  });
});
