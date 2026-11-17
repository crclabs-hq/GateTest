'use strict';

/**
 * Independent security read of #8428 (rename part 1): attack cases against the
 * repo-URL parser, the paid-session binding and every place the git-host token
 * is attached. Each case fails if the code admits a host it should not, or sends
 * the token anywhere but the configured git host over https.
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { parseHostedRepoUrl, boundHostMatches } = require('../website/app/lib/repo-url.js');
const { decidePaidSession } = require('../website/app/lib/paid-session.js');
const { credentialMayGoTo, bearerHeaderFor } = require('../website/app/lib/host-credential.js');
const { isSameGitHost, isGitHostDomain } = require('../src/core/git-host-config.js');
const { classifyRemote, openPullRequest } = require('../src/core/auto-pr-host.js');

const GLC = 'glc_' + 'a'.repeat(64);
const ENV_KEYS = ['MERJAX_BASE_URL', 'GLUECRON_BASE_URL', 'MERJAX_API_TOKEN', 'GLUECRON_API_TOKEN'];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});
function setEnv(vars) {
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, vars);
}

describe('parseHostedRepoUrl: only the exact git-host and GitHub names', () => {
  it('refuses userinfo, look-alike, port, trailing-dot, IDN and non-http forms', () => {
    for (const u of [
      'https://merjax.com@evil.com/acme/widgets',
      'https://gluecron.com@evil.com/acme/widgets',
      'https://evil.com@merjax.com/acme/widgets',
      'https://merjax.com:@evil.com/acme/widgets',
      'https://evil.com\\@merjax.com/acme/widgets',
      'https://evil.com#@merjax.com/acme/widgets',
      'https://evil.com?@merjax.com/acme/widgets',
      'merjax.com.evil.com/acme/widgets',
      'https://merjax.com.evil.com/acme/widgets',
      'evilmerjax.com/acme/widgets',
      'https://evil-merjax.com/acme/widgets',
      'https://merjax.co/acme/widgets',
      'https://merjax.com:8443/acme/widgets',
      'merjax.com:22/acme/widgets',
      'https://merjax.com./acme/widgets',
      'https://gluecron.com./acme/widgets',
      'https://xn--mrjax-6ve.com/acme/widgets', // punycode look-alike
      'https://m\u0435rjax.com/acme/widgets', // Cyrillic e (punycode, a different host)
      '//merjax.com/acme/widgets',
      '/acme/widgets',
      'acme/widgets',
      'git@merjax.com:acme/widgets.git',
      'ssh://git@merjax.com/acme/widgets.git',
      'git://merjax.com/acme/widgets.git',
      'ftp://merjax.com/acme/widgets',
      'file://merjax.com/acme/widgets',
      'javascript://merjax.com/acme/widgets',
      'https://api.merjax.com/acme/widgets',
      'https://evil.com/merjax.com/acme/widgets',
      'https://merjax.com/../acme',
      'https://merjax.com/acme/..',
    ]) assert.equal(parseHostedRepoUrl(u), null, u);
  });

  it('accepts the documented names in any case, http or https, and maps them to the git host only', () => {
    const glc = { host: 'gluecron', owner: 'acme', repo: 'widgets' };
    for (const u of ['https://MERJAX.COM/acme/widgets', 'http://merjax.com/acme/widgets', 'https://www.merjax.com/acme/widgets.git', 'https://GlueCron.com/acme/widgets', 'merjax.com/acme/widgets']) {
      assert.deepEqual(parseHostedRepoUrl(u), glc, u);
    }
  });

  it('forms the URL standard normalises to the exact host are that host, not a bypass', () => {
    // WHATWG URL drops the default port and IDNA maps U+3002 to '.', so both name merjax.com itself.
    for (const u of ['https://merjax.com:443/acme/widgets', 'https://merjax\u3002com/acme/widgets']) {
      assert.equal(new URL(u).hostname, 'merjax.com', u);
      assert.deepEqual(parseHostedRepoUrl(u), { host: 'gluecron', owner: 'acme', repo: 'widgets' }, u);
    }
  });
});

describe('paid-session binding does not widen across hosts', () => {
  const session = (repoUrl) => ({ paid: true, tier: 'full', repoUrl });
  const decide = (bought, asked) => decidePaidSession({ capability: 'scan', session: session(bought), target: { repoUrl: asked } });

  it('a session bought for one host never authorises the same owner/repo on another host', () => {
    // Control: the same target on the same host is allowed, so a refusal below is the binding, not the tier.
    assert.equal(decide('https://merjax.com/acme/widgets', 'merjax.com/acme/widgets').ok, true);
    for (const [bought, asked] of [
      ['https://github.com/acme/widgets', 'https://merjax.com/acme/widgets'],
      ['https://merjax.com/acme/widgets', 'https://github.com/acme/widgets'],
      ['https://merjax.com/acme/widgets', 'https://merjax.com.evil.com/acme/widgets'],
      ['https://merjax.com/acme/widgets', 'https://merjax.com/acme/other'],
      ['https://merjax.com/acme/widgets', 'https://merjax.com@evil.com/acme/widgets'],
    ]) assert.equal(decide(bought, asked).ok, false, `${bought} -> ${asked}`);
  });

  it('boundHostMatches is exact: no subdomain, suffix, case, trailing dot or port', () => {
    for (const h of ['api.merjax.com', 'merjax.com.evil.com', 'evilmerjax.com', 'MERJAX.COM', 'merjax.com.', 'merjax.com:443', '', null, undefined, ['merjax.com']]) {
      assert.equal(boundHostMatches('gluecron', h), false, String(h));
    }
    assert.equal(boundHostMatches('github', 'gluecron.com'), false);
    assert.equal(boundHostMatches('evil', 'merjax.com'), false);
    assert.equal(boundHostMatches('__proto__', 'merjax.com'), false);
  });
});

describe('git-host token goes only to the configured host, over https', () => {
  it('isSameGitHost twins only the two exact names', () => {
    assert.equal(isSameGitHost('merjax.com', 'gluecron.com'), true);
    for (const h of ['evil.com', 'api.merjax.com', 'merjax.com.evil.com', 'merjax.com.', 'evilmerjax.com', 'xn--mrjax-6ve.com']) {
      assert.equal(isSameGitHost('merjax.com', h), false, h);
    }
    // A self-hosted instance never twins with the public names, in either direction.
    assert.equal(isSameGitHost('git.example.com', 'merjax.com'), false);
    assert.equal(isSameGitHost('merjax.com', 'git.example.com'), false);
    assert.equal(isGitHostDomain('merjax.com.evil.com'), false);
    assert.equal(isGitHostDomain('notmerjax.com'), false);
  });

  it('credentialMayGoTo: default config sends the glc_ token to merjax.com / gluecron.com over https only', () => {
    setEnv({ MERJAX_API_TOKEN: GLC });
    assert.equal(credentialMayGoTo('https://merjax.com/api/v2/repos/a/b', GLC), true);
    assert.equal(credentialMayGoTo('https://gluecron.com/api/v2/repos/a/b', GLC), true);
    for (const u of [
      'http://merjax.com/api/v2/repos/a/b',
      'http://gluecron.com/api/v2/repos/a/b',
      'https://merjax.com.evil.com/x',
      'https://evil.com/x',
      'https://api.merjax.com/x',
      'https://merjax.com@evil.com/x',
      'https://github.com/x',
      'https://api.github.com/x',
      'https://codeload.github.com/x',
      'https://xn--mrjax-6ve.com/x',
      'ws://merjax.com/x',
    ]) {
      assert.equal(credentialMayGoTo(u, GLC), false, u);
      assert.deepEqual(bearerHeaderFor(u, GLC), {}, u);
    }
  });

  it('credentialMayGoTo: a self-hosted base URL does not let the token reach the public names', () => {
    setEnv({ MERJAX_BASE_URL: 'https://git.example.com', MERJAX_API_TOKEN: GLC });
    assert.equal(credentialMayGoTo('https://git.example.com/x', GLC), true);
    assert.equal(credentialMayGoTo('https://merjax.com/x', GLC), false);
    assert.equal(credentialMayGoTo('https://gluecron.com/x', GLC), false);
  });

  it('credentialMayGoTo: the legacy alias base URL scopes exactly like the new name', () => {
    setEnv({ GLUECRON_BASE_URL: 'https://git.example.com', GLUECRON_API_TOKEN: GLC });
    assert.equal(credentialMayGoTo('https://git.example.com/x', GLC), true);
    assert.equal(credentialMayGoTo('https://merjax.com/x', GLC), false);
  });

  it('a GitHub token never goes to the git host, and a glc_ token never goes to GitHub', () => {
    setEnv({ MERJAX_API_TOKEN: GLC });
    assert.equal(credentialMayGoTo('https://merjax.com/x', 'ghp_' + 'b'.repeat(36)), false);
    assert.equal(credentialMayGoTo('https://api.github.com/x', GLC), false);
  });
});

describe('auto-PR: the token is built only for the configured host', () => {
  it('classifies only exact git-host remotes as the token-holding host', () => {
    const env = {};
    for (const u of [
      'https://merjax.com@evil.com/acme/widgets.git',
      'https://merjax.com.evil.com/acme/widgets.git',
      'git@merjax.com.evil.com:acme/widgets.git',
      'https://api.merjax.com/acme/widgets.git',
      'https://merjax.com./acme/widgets.git',
      'https://evilmerjax.com/acme/widgets.git',
    ]) {
      const { parseGitRemote } = require('../src/core/auto-pr-host.js');
      assert.notEqual(classifyRemote(parseGitRemote(u), env), 'gluecron', u);
    }
  });

  it('a gluecron remote on http or ssh still sends the token to https://<exact host>', async () => {
    for (const [remoteUrl, want] of [
      ['http://merjax.com/acme/widgets.git', 'https://merjax.com'],
      ['git@gluecron.com:acme/widgets.git', 'https://gluecron.com'],
      ['ssh://git@merjax.com:2222/acme/widgets.git', 'https://merjax.com'],
    ]) {
      let seen = null;
      const r = await openPullRequest({
        remoteUrl, base: 'main', head: 'fix', title: 't', body: 'b',
        env: { MERJAX_API_TOKEN: GLC },
        runGh: () => { throw new Error('gh must not run for the git host'); },
        BridgeClass: class { constructor(o) { seen = o; } async createPullRequest() { return { number: 1 }; } },
      });
      assert.equal(r.host, 'gluecron', remoteUrl);
      assert.equal(seen && seen.baseUrl, want, remoteUrl);
    }
  });

  it('with a self-hosted base URL, a merjax.com remote is not given the self-hosted token', async () => {
    let built = false;
    const r = await openPullRequest({
      remoteUrl: 'https://merjax.com/acme/widgets.git', base: 'main', head: 'fix', title: 't', body: 'b',
      env: { MERJAX_BASE_URL: 'https://git.example.com', MERJAX_API_TOKEN: GLC },
      runGh: () => { throw new Error('gh must not run'); },
      BridgeClass: class { constructor() { built = true; } },
    });
    assert.equal(r.opened, false);
    assert.equal(built, false);
    assert.doesNotMatch(r.reason, new RegExp(GLC));
  });
});
