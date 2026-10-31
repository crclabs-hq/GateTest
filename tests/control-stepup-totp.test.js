'use strict';
/**
 * Mission Control S0 step-up TOTP (RFC 6238) and recovery codes.
 * Controls: the RFC 6238 SHA1 vectors match; +-1 step accepted, +-2 refused;
 * a used step is refused; a used recovery code is refused; the secret is
 * encrypted at rest; DB down refuses.
 */

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { fakeStepupDb } = require('./helpers/control-stepup-db');

process.env.GATETEST_SECRETS_MASTER_KEY = crypto.randomBytes(32).toString('hex');
const DIR = 'app/lib/control/stepup/';
const T0 = Date.parse('2026-11-01T00:00:00Z');
const STEP = 30000;

describe('TOTP primitives (RFC 6238 appendix B, SHA1, 8-digit vectors truncated to 6)', () => {
  const totp = loadTsRoute(DIR + 'totp.ts', { './db': fakeStepupDb().module });
  const secret = Buffer.from('12345678901234567890');
  it('matches the published vectors', () => {
    // RFC 6238: T=59 -> 94287082, T=1111111109 -> 07081804, T=1234567890 -> 89005924 (last 6 digits).
    assert.equal(totp.codeForStep(secret, Math.floor(59 / 30)), '287082');
    assert.equal(totp.codeForStep(secret, Math.floor(1111111109 / 30)), '081804');
    assert.equal(totp.codeForStep(secret, Math.floor(1234567890 / 30)), '005924');
  });
  it('control: a wrong code does not match; base32 round-trips', () => {
    assert.equal(totp.matchStep(secret, '000000', 59000), null);
    assert.deepEqual(totp.base32Decode(totp.base32Encode(secret)), secret);
  });
});

describe('TOTP enrolment, verification and replay', () => {
  let db, totp, secret;
  const codeAt = (offsetSteps, now = T0) => totp.codeForStep(secret, Math.floor(now / STEP) + offsetSteps);
  beforeEach(async () => {
    db = fakeStepupDb();
    totp = loadTsRoute(DIR + 'totp.ts', { './db': db.module });
    const enrolled = await totp.enrollTotp('craig', 'GateTest');
    assert.equal(enrolled.ok, true);
    secret = totp.base32Decode(enrolled.secret);
  });

  it('the secret is encrypted at rest and never stored as plaintext or base32', () => {
    const row = db.totp.get('craig');
    assert.match(row.key_version, /^v1:/);
    assert.ok(!JSON.stringify(row).includes(secret.toString('base64')));
    assert.ok(!JSON.stringify(row).includes(secret.toString('hex')));
  });

  it('accepts the current step and confirms enrolment once', async () => {
    const r = await totp.verifyTotp('craig', codeAt(0), T0);
    assert.deepEqual(r, { ok: true, firstConfirm: true });
    assert.equal(await totp.hasConfirmedTotp('craig'), true);
  });

  it('a replayed step is refused (control: the next step is accepted)', async () => {
    assert.equal((await totp.verifyTotp('craig', codeAt(0), T0)).ok, true);
    assert.deepEqual(await totp.verifyTotp('craig', codeAt(0), T0), { ok: false, reason: 'replayed_step' });
    assert.equal((await totp.verifyTotp('craig', codeAt(1, T0 + STEP), T0 + STEP)).ok, true);
  });

  it('an older step than one already accepted is refused too', async () => {
    assert.equal((await totp.verifyTotp('craig', codeAt(1), T0)).ok, true); // +1 accepted
    assert.equal((await totp.verifyTotp('craig', codeAt(0), T0)).reason, 'replayed_step');
  });

  it('accepts -1 and +1 steps, refuses -2 and +2', async () => {
    assert.equal((await totp.verifyTotp('craig', codeAt(-1), T0)).ok, true);
    db.totp.get('craig').last_step = 0;
    assert.equal((await totp.verifyTotp('craig', codeAt(1), T0)).ok, true);
    db.totp.get('craig').last_step = 0;
    assert.equal((await totp.verifyTotp('craig', codeAt(-2), T0)).reason, 'bad_code');
    assert.equal((await totp.verifyTotp('craig', codeAt(2), T0)).reason, 'bad_code');
  });

  it('malformed codes are refused without a query', async () => {
    const n = db.queries.length;
    for (const bad of ['', '12345', '1234567', 'abcdef', null, undefined]) {
      assert.equal((await totp.verifyTotp('craig', bad, T0)).ok, false);
    }
    assert.equal(db.queries.length, n);
  });

  it('an unenrolled login is refused; a confirmed login cannot be re-enrolled over', async () => {
    assert.equal((await totp.verifyTotp('nobody', '123456', T0)).reason, 'not_enrolled');
    await totp.verifyTotp('craig', codeAt(0), T0);
    assert.equal((await totp.enrollTotp('craig', 'GateTest')).reason, 'already_enrolled');
  });

  it('DB down means refused', async () => {
    db.fail = true;
    assert.deepEqual(await totp.verifyTotp('craig', codeAt(0), T0), { ok: false, reason: 'store_unavailable' });
  });
});

describe('recovery codes', () => {
  let db, totp, codes;
  beforeEach(async () => {
    db = fakeStepupDb();
    totp = loadTsRoute(DIR + 'totp.ts', { './db': db.module });
    codes = (await totp.generateRecoveryCodes('craig')).codes;
  });

  it('makes 10 distinct codes, stored only as hashes', () => {
    assert.equal(codes.length, 10);
    assert.equal(new Set(codes).size, 10);
    for (const c of codes) assert.ok(db.recovery.every((r) => !r.code_hash.includes(c.replace(/-/g, '')) && r.code_hash.length === 64));
  });

  it('a code works once; the same code again is refused (control: another code still works)', async () => {
    assert.equal((await totp.consumeRecoveryCode('craig', codes[0])).ok, true);
    assert.deepEqual(await totp.consumeRecoveryCode('craig', codes[0]), { ok: false, reason: 'bad_code' });
    assert.equal((await totp.consumeRecoveryCode('craig', codes[1].toUpperCase())).ok, true);
  });

  it('a code belongs to its login; garbage is refused; DB down is refused', async () => {
    assert.equal((await totp.consumeRecoveryCode('someone-else', codes[2])).ok, false);
    assert.equal((await totp.consumeRecoveryCode('craig', 'aaaa-bbbb')).ok, false);
    db.fail = true;
    assert.deepEqual(await totp.consumeRecoveryCode('craig', codes[3]), { ok: false, reason: 'store_unavailable' });
  });
});
