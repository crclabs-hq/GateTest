'use strict';

const { describe, it } = require('node:test');
const assert = require('assert');
const crypto = require('crypto');

const {
  TOKEN_PREFIX,
  MAX_GRACE_PERIOD_SEC,
  CLOCK_SKEW_MS,
  signOfflineEntitlementToken,
  verifyOfflineEntitlementToken,
  hasOfflineFeature,
} = require('../src/core/offline-entitlement-token');

function makeKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

const BASE_NOW = Date.parse('2026-12-01T00:00:00.000Z');
const ISSUED_AT = BASE_NOW;
const EXPIRES_AT = BASE_NOW + (7 * 24 * 60 * 60 * 1000);
const GRACE_SEC = 3600;

function baseClaims(overrides = {}) {
  return {
    version: 1,
    orgId: 'org_acme',
    tier: 'enterprise',
    features: ['airgap-scan', 'sso'],
    issuedAt: ISSUED_AT,
    expiresAt: EXPIRES_AT,
    gracePeriodSec: GRACE_SEC,
    keyId: 'key-2026-01',
    ...overrides,
  };
}

describe('GT-F.126 offline entitlement tokens: sign & active verification', () => {
  const k1 = makeKeyPair();
  const keys = { 'key-2026-01': k1.publicPem };

  it('signs canonical gtent1 token and verifies active control pair', () => {
    const tokenA = signOfflineEntitlementToken(baseClaims(), k1.privatePem);
    const reordered = {
      keyId: 'key-2026-01', gracePeriodSec: GRACE_SEC, expiresAt: EXPIRES_AT,
      issuedAt: ISSUED_AT, features: ['airgap-scan', 'sso'], tier: 'enterprise',
      orgId: 'org_acme', version: 1,
    };
    const tokenB = signOfflineEntitlementToken(reordered, k1.privatePem);
    assert.equal(tokenA, tokenB, 'canonical JSON produces identical deterministic token');
    assert.ok(tokenA.startsWith(`${TOKEN_PREFIX}.`));
    assert.equal(tokenA.split('.').length, 3);

    const active = verifyOfflineEntitlementToken(tokenA, { publicKeysById: keys, now: ISSUED_AT + 1000 });
    assert.equal(active.status, 'PASSED');
    assert.equal(active.valid, true);
    assert.equal(active.reason, 'active');
    assert.equal(active.inGrace, false);
    assert.equal(active.warning, null);
    assert.equal(active.claims.orgId, 'org_acme');
    assert.equal(hasOfflineFeature(active, 'airgap-scan'), true);
    assert.equal(hasOfflineFeature(active, 'unlisted-feature'), false);

    const viaMap = verifyOfflineEntitlementToken(tokenA, {
      publicKeysById: new Map([['key-2026-01', k1.publicPem]]),
      now: EXPIRES_AT,
    });
    assert.equal(viaMap.status, 'PASSED');
    assert.equal(viaMap.inGrace, false);
  });

  it('enforces grace period honestly with allowGrace true vs false', () => {
    const token = signOfflineEntitlementToken(baseClaims(), k1.privatePem);
    const duringGrace = EXPIRES_AT + (120 * 1000);

    const allowed = verifyOfflineEntitlementToken(token, { publicKeysById: keys, now: duringGrace, allowGrace: true });
    assert.equal(allowed.status, 'PASSED');
    assert.equal(allowed.inGrace, true);
    assert.equal(allowed.graceRemainingSec, 3480);
    assert.equal(allowed.warning, 'offline_token_in_grace_period');
    assert.equal(hasOfflineFeature(allowed, 'sso'), true);

    const disallowed = verifyOfflineEntitlementToken(token, { publicKeysById: keys, now: duringGrace, allowGrace: false });
    assert.equal(disallowed.status, 'BLOCKED');
    assert.equal(disallowed.inGrace, false);
    assert.equal(disallowed.claims, null);
    assert.equal(hasOfflineFeature(disallowed, 'sso'), false);
  });

  it('blocks post-grace expired tokens and enforces 60s clock-skew guard', () => {
    const token = signOfflineEntitlementToken(baseClaims(), k1.privatePem);

    const withinSkew = verifyOfflineEntitlementToken(token, { publicKeysById: keys, now: ISSUED_AT - CLOCK_SKEW_MS });
    assert.equal(withinSkew.status, 'PASSED');

    const tooEarly = verifyOfflineEntitlementToken(token, { publicKeysById: keys, now: ISSUED_AT - CLOCK_SKEW_MS - 1 });
    assert.equal(tooEarly.status, 'BLOCKED');
    assert.equal(tooEarly.reason, 'token_not_yet_valid');
    assert.equal(hasOfflineFeature(tooEarly, 'airgap-scan'), false);

    const expired = verifyOfflineEntitlementToken(token, { publicKeysById: keys, now: EXPIRES_AT + (GRACE_SEC * 1000) + 1 });
    assert.equal(expired.status, 'BLOCKED');
    assert.equal(expired.reason, 'token_expired');
    assert.equal(hasOfflineFeature(expired, 'airgap-scan'), false);
  });
});

describe('GT-F.126 tamper resistance, key isolation, and NOT CHECKED honesty', () => {
  const k1 = makeKeyPair();
  const k2 = makeKeyPair();
  const keys = { 'key-2026-01': k1.publicPem };

  it('blocks 1-byte tampered payload, tampered signature, and wrong prefix', () => {
    const token = signOfflineEntitlementToken(baseClaims(), k1.privatePem);
    const [prefix, payloadB64, sigB64] = token.split('.');

    const payloadBytes = Buffer.from(payloadB64, 'base64url');
    const orgIdx = payloadBytes.indexOf('org_acme');
    assert.ok(orgIdx > 0);
    payloadBytes[orgIdx + 4] ^= 0x01; // 1-byte tamper inside valid JSON string
    const tamperedPayloadToken = `${prefix}.${payloadBytes.toString('base64url')}.${sigB64}`;
    const resPayload = verifyOfflineEntitlementToken(tamperedPayloadToken, { publicKeysById: keys, now: ISSUED_AT + 1000 });
    assert.equal(resPayload.status, 'BLOCKED');
    assert.equal(resPayload.reason, 'invalid_signature');
    assert.equal(hasOfflineFeature(resPayload, 'airgap-scan'), false);

    const sigBytes = Buffer.from(sigB64, 'base64url');
    sigBytes[0] ^= 0x01;
    const tamperedSigToken = `${prefix}.${payloadB64}.${sigBytes.toString('base64url')}`;
    const resSig = verifyOfflineEntitlementToken(tamperedSigToken, { publicKeysById: keys, now: ISSUED_AT + 1000 });
    assert.equal(resSig.status, 'BLOCKED');
    assert.equal(resSig.reason, 'invalid_signature');

    const badPrefix = verifyOfflineEntitlementToken(`gtent2.${payloadB64}.${sigB64}`, { publicKeysById: keys, now: ISSUED_AT + 1000 });
    assert.equal(badPrefix.status, 'BLOCKED');
    assert.equal(badPrefix.reason, 'malformed_token');
  });

  it('blocks unknown keyId, wrong public key, and never trusts embedded keys', () => {
    const token = signOfflineEntitlementToken(baseClaims(), k1.privatePem);

    const unknownId = verifyOfflineEntitlementToken(token, { publicKeysById: { 'key-other': k1.publicPem }, now: ISSUED_AT + 1000 });
    assert.equal(unknownId.status, 'BLOCKED');
    assert.equal(unknownId.reason, 'unknown_key_id');

    const wrongKey = verifyOfflineEntitlementToken(token, { publicKeysById: { 'key-2026-01': k2.publicPem }, now: ISSUED_AT + 1000 });
    assert.equal(wrongKey.status, 'BLOCKED');
    assert.equal(wrongKey.reason, 'invalid_signature');

    const forgedPayload = JSON.stringify({ ...baseClaims(), publicKey: k2.publicPem });
    const forgedB64 = Buffer.from(forgedPayload, 'utf8').toString('base64url');
    const forgedSig = crypto.sign(null, Buffer.from(`${TOKEN_PREFIX}.${forgedB64}`, 'utf8'), k2.privatePem).toString('base64url');
    const embeddedRes = verifyOfflineEntitlementToken(`${TOKEN_PREFIX}.${forgedB64}.${forgedSig}`, {
      publicKeysById: keys,
      now: ISSUED_AT + 1000,
    });
    assert.equal(embeddedRes.status, 'BLOCKED');
    assert.equal(embeddedRes.reason, 'invalid_signature');
  });

  it('returns honest NOT CHECKED when keys, token, or clock are missing and rejects invalid claims', () => {
    const token = signOfflineEntitlementToken(baseClaims(), k1.privatePem);

    for (const missingKeys of [undefined, null, {}, new Map()]) {
      const res = verifyOfflineEntitlementToken(token, { publicKeysById: missingKeys, now: ISSUED_AT + 1000 });
      assert.equal(res.status, 'NOT CHECKED');
      assert.equal(res.reason, 'missing_public_keys');
      assert.equal(hasOfflineFeature(res, 'airgap-scan'), false);
    }
    for (const missingToken of [undefined, null, '', '   ']) {
      const res = verifyOfflineEntitlementToken(missingToken, { publicKeysById: keys, now: ISSUED_AT + 1000 });
      assert.equal(res.status, 'NOT CHECKED');
      assert.equal(res.reason, 'missing_token');
    }
    const badNow = verifyOfflineEntitlementToken(token, { publicKeysById: keys, now: Number.NaN });
    assert.equal(badNow.status, 'NOT CHECKED');
    assert.equal(badNow.reason, 'invalid_clock_time');

    assert.throws(() => signOfflineEntitlementToken(baseClaims({ gracePeriodSec: MAX_GRACE_PERIOD_SEC + 1 }), k1.privatePem));
    assert.throws(() => signOfflineEntitlementToken(baseClaims({ gracePeriodSec: -1 }), k1.privatePem));
    assert.throws(() => signOfflineEntitlementToken(baseClaims({ expiresAt: ISSUED_AT }), k1.privatePem));
    assert.throws(() => signOfflineEntitlementToken(baseClaims({ version: 2 }), k1.privatePem));
    assert.equal(hasOfflineFeature(null, 'airgap-scan'), false);
    assert.equal(hasOfflineFeature({ status: 'PASSED', claims: { features: ['sso'] } }, ''), false);
  });
});
