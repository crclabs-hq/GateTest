'use strict';
// Tenant scoping of /api/github/callback: `installation_id` is a claim from an
// unauthenticated GET; a customer is linked to it only when GitHub lists it
// for their own token. Control pair: the owner is linked, a stranger is not.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { installationOwnership, identityToLink } = require(path.join(__dirname, '..', 'website', 'app', 'lib', 'installation-claim.js'));

const listing = (ids, status = 200) => async (_m, p) => ({ status, data: { installations: ids.map((id) => ({ id })), path: p } });

describe('installationOwnership', () => {
  it('control: an installation GitHub lists for the user is owned', async () => {
    assert.deepEqual(await installationOwnership({ userToken: 't', installationId: '77', githubApi: listing([5, 77]) }), { state: 'owned' });
  });
  it("another customer's installation id is not_owned, never owned", async () => {
    assert.deepEqual(await installationOwnership({ userToken: 't', installationId: '99', githubApi: listing([5, 77]) }), { state: 'not_owned' });
  });
  it('no user token is not_checked, not owned', async () => {
    const r = await installationOwnership({ userToken: null, installationId: '77', githubApi: listing([77]) });
    assert.equal(r.state, 'not_checked');
  });
  it('a GitHub error or a throw is not_checked', async () => {
    assert.equal((await installationOwnership({ userToken: 't', installationId: '77', githubApi: listing([77], 403) })).state, 'not_checked');
    assert.equal((await installationOwnership({ userToken: 't', installationId: '77', githubApi: async () => { throw new Error('boom'); } })).state, 'not_checked');
  });
  it('a malformed id is not_owned without asking GitHub', async () => {
    let asked = false;
    const r = await installationOwnership({ userToken: 't', installationId: '7; DROP', githubApi: async () => { asked = true; return {}; } });
    assert.deepEqual(r, { state: 'not_owned' });
    assert.equal(asked, false);
  });
  it('finds the installation on a later page', async () => {
    const api = async (_m, p) => (p.endsWith('&page=1')
      ? { status: 200, data: { installations: Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i })) } }
      : { status: 200, data: { installations: [{ id: 42 }] } });
    assert.deepEqual(await installationOwnership({ userToken: 't', installationId: '42', githubApi: api }), { state: 'owned' });
  });
});

describe('identityToLink', () => {
  const who = { email: 'a@x.io', login: 'a' };
  it('control: owned links the identity', () => {
    assert.deepEqual(identityToLink({ ownership: { state: 'owned' }, ...who }), { email: 'a@x.io', login: 'a', linked: true, why: 'owned' });
  });
  it('not_owned and not_checked link nothing and say why', () => {
    for (const ownership of [{ state: 'not_owned' }, { state: 'not_checked', reason: 'no token' }]) {
      const r = identityToLink({ ownership, ...who });
      assert.equal(r.linked, false);
      assert.equal(r.email, null);
      assert.equal(r.login, null);
      assert.match(r.why, /not linked/);
    }
  });
});
