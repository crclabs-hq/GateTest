'use strict';
/**
 * Mission Control S0 step-up TOTP (RFC 6238) and recovery codes.
 * Controls: the RFC 6238 SHA1 vectors match; +-1 step accepted, +-2 refused;
 * a used step is refused; a used recovery code is refused; the secret is
 * encrypted at rest; DB down refuses.
 */

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { fakeStepupDb } = require('./helpers/control-stepup-db');

const SAVED_KEY = process.env.GATETEST_SECRETS_MASTER_KEY;
process.env.GATETEST_SECRETS_MASTER_KEY = crypto.randomBytes(32).toString('hex');
after(() => { if (SAVED_KEY === undefined) delete process.env.GATETEST_SECRETS_MASTER_KEY; else process.env.GATETEST_SECRETS_MASTER_KEY = SAVED_KEY; });
const DIR = 'app/lib/control/stepup/';
const T0 = Date.parse('2026-11-01T00:00:00Z');
const STEP = 30000;

// An independent RFC 4226/6238 oracle, so the module is checked against code it did not write.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32decode(text) {
  let bits = 0, value = 0;
  const out = [];
  for (const ch of text) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
function hotp(secret, step) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac('sha1', secret).update(msg).digest();
  const off = mac[19] & 15;
  return String((mac.readUInt32BE(off) & 0x7fffffff) % 1000000).padStart(6, '0');
}

describe('TOTP against the RFC 6238 appendix B SHA1 vectors (last 6 of the 8-digit codes)', () => {
  const vault = require('../website/app/lib/secrets/crypto.js');
  const rfcSecret = Buffer.from('12345678901234567890');
  async function verifyAt(seconds, code) {
    const db = fakeStepupDb();
    const totp = loadTsRoute(DIR + 'totp.ts', { './db': db.module });
    const rec = vault.encrypt(vault.loadKeyring(), 'control-totp:vec', rfcSecret.toString('base64'));
    db.totp.set('vec', { login: 'vec', secret_ct: rec.ciphertext, secret_iv: rec.iv, secret_tag: rec.tag, key_version: rec.keyVersion, confirmed_at: null, last_step: 0 });
    return totp.verifyTotp('vec', code, seconds * 1000);
  }
  it('accepts the published codes at their times', async () => {
    assert.equal((await verifyAt(59, '287082')).ok, true);
    assert.equal((await verifyAt(1111111109, '081804')).ok, true);
    assert.equal((await verifyAt(1234567890, '005924')).ok, true);
  });
  it('control: the right code at the wrong time, and a wrong code at the right time, are refused', async () => {
    assert.equal((await verifyAt(1234567890 + 120, '005924')).ok, false);
    assert.equal((await verifyAt(59, '287083')).ok, false);
  });
  it('the oracle agrees with the vectors', () => {
    assert.equal(hotp(rfcSecret, Math.floor(59 / 30)), '287082');
  });
});

describe('TOTP enrolment, verification and replay', () => {
  let db, totp, secret;
  const codeAt = (offsetSteps, now = T0) => hotp(secret, Math.floor(now / STEP) + offsetSteps);
  beforeEach(async () => {
    db = fakeStepupDb();
    totp = loadTsRoute(DIR + 'totp.ts', { './db': db.module });
    const enrolled = await totp.enrollTotp('craig', 'GateTest');
    assert.equal(enrolled.ok, true);
    secret = b32decode(enrolled.secret);
  });

  it('the secret is encrypted at rest and never stored as plaintext or base32', () => {
    const row = db.totp.get('craig');
    // The current envelope format (v2 binds the key version into the AAD).
    assert.match(row.key_version, /^v2:[0-9a-f]{16}$/);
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
