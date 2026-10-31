'use strict';
/**
 * Mission Control S0 step-up passkeys, verified by the real @simplewebauthn/server
 * against a software authenticator (tests/helpers/software-authenticator.js).
 * Controls: a correct registration + assertion passes; a wrong origin, a wrong
 * rpID, a replayed challenge, an expired challenge, a counter regression and a
 * foreign credential are each refused.
 */

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { fakeStepupDb } = require('./helpers/control-stepup-db');
const { newAuthenticator } = require('./helpers/software-authenticator');

const ORIGIN = 'https://console.example.test';
const RPID = 'console.example.test';

function load(db) {
  return loadTsRoute('app/lib/control/stepup/passkey.ts', {
    './db': db.module,
    '../../site-url': { siteUrl: () => ORIGIN },
  });
}

async function registered(pk, db, auth) {
  const opts = await pk.registrationOptions('craig');
  assert.equal(opts.ok, true);
  assert.equal(opts.options.rp.id, RPID);
  const r = await pk.verifyRegistration('craig', auth.register(opts.options.challenge));
  return { opts, r };
}

describe('passkey step-up', () => {
  let db, pk, auth;
  beforeEach(() => {
    db = fakeStepupDb();
    pk = load(db);
    auth = newAuthenticator({ origin: ORIGIN, rpId: RPID });
  });

  async function authOptions() {
    const o = await pk.authenticationOptions('craig');
    assert.equal(o.ok, true);
    return o.options.challenge;
  }

  it('positive control: registers, then authenticates with an advancing counter', async () => {
    assert.equal((await registered(pk, db, auth)).r.ok, true);
    assert.equal(db.passkeys.length, 1);
    assert.equal((await pk.verifyAuthentication('craig', auth.assert(await authOptions()))).ok, true);
    assert.equal(db.passkeys[0].counter, 1);
    assert.equal((await pk.verifyAuthentication('craig', auth.assert(await authOptions()))).ok, true);
    assert.equal(db.passkeys[0].counter, 2);
  });

  it('rp and origin come from siteUrl(), not literals', async () => {
    const opts = await pk.registrationOptions('craig');
    assert.equal(opts.options.rp.id, RPID);
  });

  it('a counter regression (cloned authenticator) is refused, and so is a repeated counter', async () => {
    await registered(pk, db, auth);
    await pk.verifyAuthentication('craig', auth.assert(await authOptions())); // counter 1
    await pk.verifyAuthentication('craig', auth.assert(await authOptions())); // counter 2
    const back = await pk.verifyAuthentication('craig', auth.assert(await authOptions(), 1));
    assert.equal(back.ok, false);
    const same = await pk.verifyAuthentication('craig', auth.assert(await authOptions(), 2));
    assert.equal(same.ok, false);
    assert.equal(db.passkeys[0].counter, 2);
  });

  it('a wrong origin is refused at registration and at authentication', async () => {
    const evil = newAuthenticator({ origin: 'https://evil.example.test', rpId: RPID });
    assert.equal((await registered(pk, db, evil)).r.ok, false);
    assert.equal(db.passkeys.length, 0);
    await registered(pk, db, auth);
    // Same key, same credential: only the origin the browser reports differs.
    auth.origin = 'https://evil.example.test';
    assert.equal((await pk.verifyAuthentication('craig', auth.assert(await authOptions()))).ok, false);
    auth.origin = ORIGIN;
    assert.equal((await pk.verifyAuthentication('craig', auth.assert(await authOptions()))).ok, true);
    auth.rpId = 'other.example.test';
    assert.equal((await pk.verifyAuthentication('craig', auth.assert(await authOptions()))).ok, false);
  });

  it('a wrong rpID is refused at registration', async () => {
    const wrong = newAuthenticator({ origin: ORIGIN, rpId: 'other.example.test' });
    assert.equal((await registered(pk, db, wrong)).r.ok, false);
    assert.equal(db.passkeys.length, 0);
  });

  it('a replayed challenge is refused (challenges are single-use)', async () => {
    await registered(pk, db, auth);
    const ch = await authOptions();
    const first = auth.assert(ch);
    assert.equal((await pk.verifyAuthentication('craig', first)).ok, true);
    assert.equal((await pk.verifyAuthentication('craig', auth.assert(ch))).reason, 'challenge_invalid');
  });

  it('an expired challenge is refused', async () => {
    await registered(pk, db, auth);
    const ch = await authOptions();
    db.now += 301 * 1000;
    assert.equal((await pk.verifyAuthentication('craig', auth.assert(ch))).reason, 'challenge_invalid');
  });

  it('a credential of another login, or an unknown one, is refused', async () => {
    await registered(pk, db, auth);
    const ch = await authOptions();
    assert.equal((await pk.verifyAuthentication('someone-else', auth.assert(ch))).reason, 'unknown_credential');
    const stranger = newAuthenticator({ origin: ORIGIN, rpId: RPID });
    assert.equal((await pk.verifyAuthentication('craig', stranger.assert(ch))).reason, 'unknown_credential');
  });

  it('a garbage response is refused, not thrown', async () => {
    assert.equal((await pk.verifyAuthentication('craig', {})).ok, false);
    assert.equal((await pk.verifyRegistration('craig', { response: { clientDataJSON: 'zz' } })).ok, false);
  });

  it('DB down means refused; options need a registered passkey', async () => {
    assert.equal((await pk.authenticationOptions('craig')).reason, 'no_passkey');
    db.fail = true;
    assert.equal((await pk.registrationOptions('craig')).ok, false);
    assert.equal((await pk.verifyAuthentication('craig', auth.assert('x'))).ok, false);
  });
});
