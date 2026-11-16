'use strict';

/**
 * The session identity behind a customer's repository credential comes only from the verified-account
 * helper (tests/verified-email-guard.test.js pins that no file reads the cookie itself). An unverified
 * session is the same as no session: it is never an account that owns a repository, and its OAuth
 * token is never the credential. Real signed cookies, the real helper, the real resolver.
 */

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { installTsRequire } = require('./helpers/route-harness');

const SECRET = 'test-secret-for-identity';
const target = { owner: 'acme', repo: 'widgets', repoUrl: 'https://github.com/acme/widgets' };

describe('customer repository credential: identity comes from the verified-account helper', () => {
  let cred, account, session;
  beforeEach(() => {
    installTsRequire();
    const lib = (f) => path.join(__dirname, '..', 'website', 'app', 'lib', f);
    cred = require(lib('customer-repo-credential.ts'));
    account = require(lib('verified-account.ts'));
    session = require(lib('customer-session.ts'));
  });
  const facts = (token) => cred.verifiedFacts(account.accountFromToken(token, SECRET));
  const ownerDeps = (token, seen) => ({
    readSession: async () => facts(token),
    ownsRepo: async (o) => { seen.email = o.email; seen.userToken = o.userToken; return { state: 'owned', via: 'host-permission' }; },
    installationToken: async () => 'ghs_install',
  });

  it('verified session: the account, its address lower-cased, its token (control)', async () => {
    const t = session.signCustomerSession('alice', 'Alice@Example.com', SECRET, 'gho_alice', true);
    assert.deepEqual(facts(t), { email: 'alice@example.com', emailVerified: true, oauthToken: 'gho_alice' });
    const seen = {};
    assert.deepEqual(await cred.resolveCustomerRepoCredential(target, ownerDeps(t, seen)), { ok: true, token: 'gho_alice', source: 'customer-session' });
    assert.equal(seen.email, 'alice@example.com');
  });

  it('unverified session: no account, no ownership lookup, no token, a 403 like no session', async () => {
    const t = session.signCustomerSession('mallory', 'victim@example.com', SECRET, 'gho_mallory', false);
    assert.equal(facts(t), null);
    const seen = {};
    const r = await cred.resolveCustomerRepoCredential(target, ownerDeps(t, seen));
    assert.deepEqual([r.ok, r.status, r.reason], [false, 403, 'no_proving_credential']);
    assert.deepEqual(seen, {}, 'ownership is never asked for an address nobody proved');
    assert.doesNotMatch(JSON.stringify(r), /gho_mallory|ghs_install|victim@/);
    const anon = await cred.readCredentialOrAnonymous(target, ownerDeps(t, {}));
    assert.deepEqual([anon.token, anon.source], ['', 'anonymous']);
  });

  it('no session, tampered cookie, expired cookie, wrong secret: no account and never throws', () => {
    const good = session.signCustomerSession('alice', 'alice@example.com', SECRET, 'gho_alice', true);
    const [a, ...rest] = good.split('.');
    const tampered = [a.slice(0, -1) + (a.endsWith('A') ? 'B' : 'A'), ...rest].join('.');
    for (const t of [undefined, null, '', 'garbage', 'a.b.c', tampered]) assert.equal(facts(t), null, String(t));
    assert.equal(cred.verifiedFacts(account.accountFromToken(good, 'another-secret')), null);
    assert.equal(cred.verifiedFacts(account.accountFromToken(good, '')), null);
    const realNow = Date.now;
    Date.now = () => realNow() + 400 * 24 * 3600 * 1000;
    try { assert.equal(facts(good), null, 'expired'); } finally { Date.now = realNow; }
    assert.equal(cred.verifiedFacts({ state: 'signed_out' }), null);
    assert.equal(cred.verifiedFacts({ state: 'unverified', login: 'x', accessToken: 'gho_x' }), null);
  });
});
