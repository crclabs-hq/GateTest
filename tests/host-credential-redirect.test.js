'use strict';

/**
 * Merjax measured 30 of 30 archive GETs answered 404: gluecron.com answers 301
 * to merjax.com, the hand-followed redirect dropped the bearer on the
 * cross-host hop, and the renamed host saw an anonymous request for a private
 * repo. The credential follows a redirect ONLY along the declared rename, over
 * https both ways, with the path unchanged. Every other hop drops it.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const LIB = path.resolve(__dirname, '..', 'website', 'app', 'lib');
const { credentialMayFollowRedirect, CANONICAL_GIT_HOSTS } = require(path.join(LIB, 'host-credential.js'));

const TOKEN = 'glc_' + 'b2'.repeat(32);
const FROM = 'https://gluecron.com/o/r/archive/HEAD.tar.gz';
// merjaxEnv reads MERJAX_BASE_URL before GLUECRON_BASE_URL, so a runner that
// exports either one would otherwise move the configured host under the suite.
const HOST_VARS = ['MERJAX_BASE_URL', 'GLUECRON_BASE_URL'];
let saved = {};
beforeEach(() => {
  saved = {};
  for (const name of HOST_VARS) { saved[name] = process.env[name]; delete process.env[name]; }
});
afterEach(() => {
  for (const name of HOST_VARS) {
    if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
  }
});

describe('credentialMayFollowRedirect', () => {
  it('the runner\'s git-host base URL does not reach the suite', () => {
    for (const name of HOST_VARS) assert.strictEqual(process.env[name], undefined, name);
  });
  it('declares one rename: gluecron.com to merjax.com', () => {
    assert.deepStrictEqual({ ...CANONICAL_GIT_HOSTS }, { 'gluecron.com': 'merjax.com' });
  });
  it('gluecron.com to merjax.com keeps the credential', () => {
    assert.strictEqual(credentialMayFollowRedirect(FROM, 'https://merjax.com/o/r/archive/HEAD.tar.gz', TOKEN), true);
  });
  it('gluecron.com to another host drops it', () => {
    assert.strictEqual(credentialMayFollowRedirect(FROM, 'https://evil.example/o/r/archive/HEAD.tar.gz', TOKEN), false);
    assert.strictEqual(credentialMayFollowRedirect(FROM, 'https://merjax.com.evil.example/o/r/archive/HEAD.tar.gz', TOKEN), false);
  });
  it('an http downgrade drops it', () => {
    assert.strictEqual(credentialMayFollowRedirect(FROM, 'http://merjax.com/o/r/archive/HEAD.tar.gz', TOKEN), false);
  });
  it('merjax.com to gluecron.com is not covered unless declared', () => {
    process.env.GLUECRON_BASE_URL = 'https://merjax.com';
    assert.strictEqual(credentialMayFollowRedirect('https://merjax.com/o/r/a.tar.gz', 'https://gluecron.com/o/r/a.tar.gz', TOKEN), false);
  });
  it('a path or query change on the canonical hop drops it', () => {
    assert.strictEqual(credentialMayFollowRedirect(FROM, 'https://merjax.com/other/r/archive/HEAD.tar.gz', TOKEN), false);
    assert.strictEqual(credentialMayFollowRedirect(FROM, 'https://merjax.com/o/r/archive/HEAD.tar.gz?x=1', TOKEN), false);
  });
  it('a different port on the canonical host drops it', () => {
    assert.strictEqual(credentialMayFollowRedirect(FROM, 'https://merjax.com:8443/o/r/archive/HEAD.tar.gz', TOKEN), false);
  });
  it('a token that is not a Gluecron credential is never carried', () => {
    assert.strictEqual(credentialMayFollowRedirect(FROM, 'https://merjax.com/o/r/archive/HEAD.tar.gz', 'ghp_notours'), false);
    assert.strictEqual(credentialMayFollowRedirect(FROM, 'https://merjax.com/o/r/archive/HEAD.tar.gz', ''), false);
  });
  it('a source that is not the configured host is not covered', () => {
    assert.strictEqual(credentialMayFollowRedirect('https://elsewhere.example/o/r/a', 'https://merjax.com/o/r/a', TOKEN), false);
  });
});
