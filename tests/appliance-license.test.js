'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const {
  LICENSE_PAYLOAD_TYPE,
  LICENSE_SCHEMA_VERSION,
  MAX_LICENSE_BYTES,
  canonicalJson,
  dssePae,
  keyIdForPublicKey,
  issueLicense,
  verifyLicense,
  readLicenseFile,
  checkPackEntitlement,
} = require('../src/core/appliance-license');

function makeKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    fingerprint: keyIdForPublicKey(publicKey),
  };
}

function samplePayload(overrides = {}) {
  return {
    schemaVersion: LICENSE_SCHEMA_VERSION,
    licenseId: 'lic-2026-0001',
    customerOrg: 'Acme Sovereign Security Corp',
    tier: 'sovereign-appliance',
    entitledPacks: ['pack-php-wp', 'pack-fintech-audit'],
    maxRepos: 50,
    issuedAt: '2026-01-01T00:00:00.000Z',
    notBefore: '2026-01-01T00:00:00.000Z',
    expiresAt: '2027-01-01T00:00:00.000Z',
    graceDays: 30,
    ...overrides,
  };
}

describe('appliance-license: canonical JSON & DSSE v1 PAE', () => {
  it('canonicalJson sorts nested keys deterministically and omits undefined properties', () => {
    const a = { z: 1, a: { d: 4, b: 2, u: undefined }, arr: [3, undefined, { y: 1, x: 2 }] };
    const b = { a: { b: 2, d: 4 }, arr: [3, null, { x: 2, y: 1 }], z: 1 };
    assert.equal(canonicalJson(a), canonicalJson(b));
    assert.equal(canonicalJson(a), '{"a":{"b":2,"d":4},"arr":[3,null,{"x":2,"y":1}],"z":1}');
  });

  it('dssePae formats official DSSEv1 pre-authentication encoding', () => {
    const pae = dssePae(LICENSE_PAYLOAD_TYPE, Buffer.from('{"ok":true}', 'utf8')).toString('utf8');
    assert.equal(pae, `DSSEv1 ${LICENSE_PAYLOAD_TYPE.length} ${LICENSE_PAYLOAD_TYPE} 11 {"ok":true}`);
  });
});

describe('appliance-license: issueLicense & verifyLicense', () => {
  const kpA = makeKeypair();
  const kpB = makeKeypair();
  const MID_2026 = Date.parse('2026-06-15T00:00:00.000Z');

  it('issues and verifies a valid Ed25519 DSSE v1 license with expected metadata', () => {
    const env = issueLicense(samplePayload(), { privateKeyPem: kpA.privateKeyPem, keyId: 'key-2026-a' });
    assert.equal(env.payloadType, LICENSE_PAYLOAD_TYPE);
    assert.equal(env.signatures.length, 1);
    assert.equal(env.signatures[0].keyid, 'key-2026-a');

    const res = verifyLicense(env, { publicKeyPem: kpA.publicKeyPem, now: MID_2026 });
    assert.equal(res.status, 'VALID');
    assert.equal(res.ok, true);
    assert.equal(res.customerOrg, 'Acme Sovereign Security Corp');
    assert.equal(res.tier, 'sovereign-appliance');
    assert.equal(res.keyId, 'key-2026-a');
    assert.equal(res.maxRepos, 50);
    assert.deepEqual(res.entitledPacks, ['pack-php-wp', 'pack-fintech-audit']);
    assert.equal(res.daysRemaining, 200);
    assert.equal(res.graceDaysRemaining, 30);
    assert.deepEqual(res.errors, []);
  });

  it('defaults graceDays to 30 and derives SPKI keyId when omitted', () => {
    const payload = samplePayload();
    delete payload.graceDays;
    const env = issueLicense(payload, { privateKeyPem: kpA.privateKeyPem });
    assert.equal(env.signatures[0].keyid, kpA.fingerprint);

    const res = verifyLicense(env, { publicKeyPem: kpA.publicKeyPem, now: MID_2026 });
    assert.equal(res.status, 'VALID');
    assert.equal(res.ok, true);
    assert.equal(res.graceDaysRemaining, 30);
    assert.equal(res.keyId, kpA.fingerprint);
  });

  it('enters GRACE_WARNING window after expiresAt and remains ok=true until graceDays end', () => {
    const env = issueLicense(samplePayload({ graceDays: 30 }), {
      privateKeyPem: kpA.privateKeyPem,
      keyId: 'key-grace',
    });
    const tenDaysPastExpiry = Date.parse('2027-01-11T00:00:00.000Z');
    const res = verifyLicense(env, { publicKeyPem: kpA.publicKeyPem, now: tenDaysPastExpiry });
    assert.equal(res.status, 'GRACE_WARNING');
    assert.equal(res.ok, true);
    assert.equal(res.daysRemaining, 0);
    assert.equal(res.graceDaysRemaining, 20);
    assert.deepEqual(res.entitledPacks, ['pack-php-wp', 'pack-fintech-audit']);
    assert.deepEqual(res.errors, []);
    assert.ok(res.warnings.length > 0);
  });

  it('returns EXPIRED with ok=false and empty entitledPacks after grace window ends', () => {
    const env = issueLicense(samplePayload({ graceDays: 30 }), {
      privateKeyPem: kpA.privateKeyPem,
      keyId: 'key-expired',
    });
    const afterGrace = Date.parse('2027-02-01T00:00:01.000Z');
    const res = verifyLicense(env, { publicKeyPem: kpA.publicKeyPem, now: afterGrace });
    assert.equal(res.status, 'EXPIRED');
    assert.equal(res.ok, false);
    assert.equal(res.daysRemaining, 0);
    assert.equal(res.graceDaysRemaining, 0);
    assert.deepEqual(res.entitledPacks, []);
    assert.match(res.errors[0], /expired/i);
  });

  it('rejects licenses whose notBefore timestamp is in the future', () => {
    const env = issueLicense(samplePayload({ notBefore: '2026-09-01T00:00:00.000Z' }), {
      privateKeyPem: kpA.privateKeyPem,
      keyId: 'key-future',
    });
    const res = verifyLicense(env, { publicKeyPem: kpA.publicKeyPem, now: MID_2026 });
    assert.equal(res.status, 'INVALID');
    assert.equal(res.ok, false);
    assert.deepEqual(res.entitledPacks, []);
    assert.match(res.errors[0], /not valid before/i);
  });

  it('rejects a single tampered byte in the signed payload', () => {
    const env = issueLicense(samplePayload(), { privateKeyPem: kpA.privateKeyPem, keyId: 'key-tamper' });
    const raw = Buffer.from(env.payload, 'base64');
    const mutated = Buffer.from(raw);
    const idx = mutated.indexOf(Buffer.from('50', 'utf8'));
    assert.ok(idx >= 0);
    mutated[idx] = '9'.charCodeAt(0);
    const tampered = { ...env, payload: mutated.toString('base64') };

    const res = verifyLicense(tampered, { publicKeyPem: kpA.publicKeyPem, now: MID_2026 });
    assert.equal(res.status, 'INVALID');
    assert.equal(res.ok, false);
    assert.deepEqual(res.entitledPacks, []);
    assert.match(res.errors[0], /signature verification failed/i);
  });

  it('rejects verification against the wrong Ed25519 public key', () => {
    const env = issueLicense(samplePayload(), { privateKeyPem: kpA.privateKeyPem, keyId: 'key-a' });
    const res = verifyLicense(env, { publicKeyPem: kpB.publicKeyPem, now: MID_2026 });
    assert.equal(res.status, 'INVALID');
    assert.equal(res.ok, false);
    assert.deepEqual(res.entitledPacks, []);
  });

  it('supports key rotation via trustedKeys map and rejects unknown keyIds', () => {
    const envA = issueLicense(samplePayload({ tier: 'agency-fleet' }), {
      privateKeyPem: kpA.privateKeyPem,
      keyId: 'rot-2026-q1',
    });
    const envB = issueLicense(samplePayload({ tier: 'enterprise-airgap' }), {
      privateKeyPem: kpB.privateKeyPem,
      keyId: 'rot-2026-q4',
    });
    const trustedKeys = {
      'rot-2026-q1': kpA.publicKeyPem,
      'rot-2026-q4': kpB.publicKeyPem,
    };

    const resA = verifyLicense(envA, { trustedKeys, now: MID_2026 });
    const resB = verifyLicense(envB, { trustedKeys, now: MID_2026 });
    assert.equal(resA.status, 'VALID');
    assert.equal(resA.tier, 'agency-fleet');
    assert.equal(resB.status, 'VALID');
    assert.equal(resB.tier, 'enterprise-airgap');

    const kpC = makeKeypair();
    const envUnknown = issueLicense(samplePayload(), {
      privateKeyPem: kpC.privateKeyPem,
      keyId: 'rot-unknown',
    });
    const resUnknown = verifyLicense(envUnknown, { trustedKeys, now: MID_2026 });
    assert.equal(resUnknown.status, 'INVALID');
    assert.equal(resUnknown.ok, false);
    assert.match(resUnknown.errors[0], /trusted keyId/i);
  });

  it('rejects revoked keyId even when key is still present in trustedKeys', () => {
    const env = issueLicense(samplePayload(), {
      privateKeyPem: kpA.privateKeyPem,
      keyId: 'key-revoked-01',
    });
    const res = verifyLicense(env, {
      trustedKeys: { 'key-revoked-01': kpA.publicKeyPem },
      revokedKeyIds: ['key-revoked-01'],
      now: MID_2026,
    });
    assert.equal(res.status, 'INVALID');
    assert.equal(res.ok, false);
    assert.equal(res.keyId, 'key-revoked-01');
    assert.match(res.errors[0], /revoked/i);
  });

  it('validates schema errors during issueLicense (invalid tier, bad maxRepos, inverted dates)', () => {
    assert.throws(
      () => issueLicense(samplePayload({ tier: 'free-hobby' }), { privateKeyPem: kpA.privateKeyPem }),
      /Invalid tier/,
    );
    assert.throws(
      () => issueLicense(samplePayload({ maxRepos: 0 }), { privateKeyPem: kpA.privateKeyPem }),
      /maxRepos/,
    );
    assert.throws(
      () => issueLicense(
        samplePayload({ notBefore: '2027-01-01T00:00:00.000Z', expiresAt: '2026-01-01T00:00:00.000Z' }),
        { privateKeyPem: kpA.privateKeyPem },
      ),
      /strictly after notBefore/,
    );
  });
});

describe('appliance-license: checkPackEntitlement', () => {
  const kp = makeKeypair();
  const MID_2026 = Date.parse('2026-06-15T00:00:00.000Z');

  it('always entitles OSS core even when license is NOT_PRESENT, INVALID, or EXPIRED', () => {
    const notPresent = verifyLicense(null, { publicKeyPem: kp.publicKeyPem });
    assert.equal(notPresent.status, 'NOT_PRESENT');

    const coreOnMissing = checkPackEntitlement(notPresent, 'core');
    assert.equal(coreOnMissing.entitled, true);
    assert.equal(coreOnMissing.reason, 'oss-core');
    assert.equal(coreOnMissing.verdict, 'PASSED');

    const coreOnNull = checkPackEntitlement(null, 'core');
    assert.equal(coreOnNull.entitled, true);
    assert.equal(coreOnNull.reason, 'oss-core');

    const commercialOnMissing = checkPackEntitlement(notPresent, 'pack-php-wp');
    assert.equal(commercialOnMissing.entitled, false);
    assert.equal(commercialOnMissing.verdict, 'NOT CHECKED');
    assert.equal(commercialOnMissing.reason, 'license-not-present');
    assert.match(commercialOnMissing.guidance, /offline/i);
  });

  it('grants wildcard pack entitlement when entitledPacks includes "*"', () => {
    const env = issueLicense(samplePayload({ entitledPacks: ['*'] }), {
      privateKeyPem: kp.privateKeyPem,
      keyId: 'key-wild',
    });
    const verified = verifyLicense(env, { publicKeyPem: kp.publicKeyPem, now: MID_2026 });
    const ent = checkPackEntitlement(verified, 'pack-healthcare-hipaa');
    assert.equal(ent.entitled, true);
    assert.equal(ent.reason, 'wildcard-entitled');
    assert.equal(ent.verdict, 'PASSED');
  });

  it('allows specifically entitled packs and fails closed on non-entitled commercial packs', () => {
    const env = issueLicense(samplePayload({ entitledPacks: ['pack-php-wp'] }), {
      privateKeyPem: kp.privateKeyPem,
      keyId: 'key-scoped',
    });
    const verified = verifyLicense(env, { publicKeyPem: kp.publicKeyPem, now: MID_2026 });

    const allowed = checkPackEntitlement(verified, 'pack-php-wp');
    assert.equal(allowed.entitled, true);
    assert.equal(allowed.reason, 'pack-entitled');
    assert.equal(allowed.verdict, 'PASSED');

    const denied = checkPackEntitlement(verified, 'pack-defense-export');
    assert.equal(denied.entitled, false);
    assert.equal(denied.reason, 'pack-not-entitled');
    assert.equal(denied.verdict, 'NOT CHECKED');
    assert.match(denied.guidance, /pack-defense-export/);
    assert.match(denied.guidance, /offline/i);
  });

  it('continues pack entitlement during GRACE_WARNING with renewal guidance, then blocks after EXPIRED', () => {
    const env = issueLicense(samplePayload({ entitledPacks: ['pack-php-wp'], graceDays: 14 }), {
      privateKeyPem: kp.privateKeyPem,
      keyId: 'key-grace-pack',
    });
    const inGrace = verifyLicense(env, {
      publicKeyPem: kp.publicKeyPem,
      now: Date.parse('2027-01-05T00:00:00.000Z'),
    });
    const graceCheck = checkPackEntitlement(inGrace, 'pack-php-wp');
    assert.equal(graceCheck.entitled, true);
    assert.equal(graceCheck.status, 'GRACE_WARNING');
    assert.match(graceCheck.guidance, /grace period/i);

    const expired = verifyLicense(env, {
      publicKeyPem: kp.publicKeyPem,
      now: Date.parse('2027-01-20T00:00:00.000Z'),
    });
    const expiredCheck = checkPackEntitlement(expired, 'pack-php-wp');
    assert.equal(expiredCheck.entitled, false);
    assert.equal(expiredCheck.verdict, 'NOT CHECKED');
    assert.equal(expiredCheck.reason, 'license-expired');
    assert.match(expiredCheck.guidance, /offline/i);

    const coreExpired = checkPackEntitlement(expired, 'core');
    assert.equal(coreExpired.entitled, true);
    assert.equal(coreExpired.reason, 'oss-core');
  });
});

describe('appliance-license: readLicenseFile (O_NOFOLLOW, size cap, ENOENT, malformed)', () => {
  const kp = makeKeypair();
  const MID_2026 = Date.parse('2026-06-15T00:00:00.000Z');

  it('reads and verifies a valid license file from disk', (t) => {
    const dir = makeTempDir('gt-lic-valid-');
    t.after(() => removeTempDir(dir));

    const env = issueLicense(samplePayload(), { privateKeyPem: kp.privateKeyPem, keyId: 'key-disk' });
    const filePath = path.join(dir, 'license.json');
    fs.writeFileSync(filePath, JSON.stringify(env, null, 2), 'utf8');

    const res = readLicenseFile(filePath, { publicKeyPem: kp.publicKeyPem, now: MID_2026 });
    assert.equal(res.status, 'VALID');
    assert.equal(res.ok, true);
    assert.equal(res.licenseId, 'lic-2026-0001');
  });

  it('returns NOT_PRESENT cleanly when license file does not exist (ENOENT)', (t) => {
    const dir = makeTempDir('gt-lic-enoent-');
    t.after(() => removeTempDir(dir));

    const res = readLicenseFile(path.join(dir, 'missing-license.json'), {
      publicKeyPem: kp.publicKeyPem,
      now: MID_2026,
    });
    assert.equal(res.status, 'NOT_PRESENT');
    assert.equal(res.ok, false);
    assert.deepEqual(res.entitledPacks, []);
  });

  it('refuses symlinked license files via O_NOFOLLOW', (t) => {
    const dir = makeTempDir('gt-lic-symlink-');
    t.after(() => removeTempDir(dir));

    const env = issueLicense(samplePayload(), { privateKeyPem: kp.privateKeyPem, keyId: 'key-sym' });
    const targetPath = path.join(dir, 'real-license.json');
    const linkPath = path.join(dir, 'link-license.json');
    fs.writeFileSync(targetPath, JSON.stringify(env), 'utf8');
    fs.symlinkSync(targetPath, linkPath);

    const res = readLicenseFile(linkPath, { publicKeyPem: kp.publicKeyPem, now: MID_2026 });
    assert.equal(res.status, 'INVALID');
    assert.equal(res.ok, false);
    assert.match(res.errors[0], /symlink|O_NOFOLLOW/i);
  });

  it('refuses oversized license files above 64 KiB cap', (t) => {
    const dir = makeTempDir('gt-lic-oversize-');
    t.after(() => removeTempDir(dir));

    const bigPath = path.join(dir, 'oversize-license.json');
    fs.writeFileSync(bigPath, ' '.repeat(MAX_LICENSE_BYTES + 128), 'utf8');

    const res = readLicenseFile(bigPath, { publicKeyPem: kp.publicKeyPem, now: MID_2026 });
    assert.equal(res.status, 'INVALID');
    assert.equal(res.ok, false);
    assert.match(res.errors[0], /exceeds maximum allowed size/i);
  });

  it('returns INVALID cleanly on malformed JSON or directory path', (t) => {
    const dir = makeTempDir('gt-lic-badjson-');
    t.after(() => removeTempDir(dir));

    const badPath = path.join(dir, 'corrupt.json');
    fs.writeFileSync(badPath, '{not valid json', 'utf8');

    const resBad = readLicenseFile(badPath, { publicKeyPem: kp.publicKeyPem, now: MID_2026 });
    assert.equal(resBad.status, 'INVALID');
    assert.equal(resBad.ok, false);
    assert.match(resBad.errors[0], /malformed JSON/i);

    const resDir = readLicenseFile(dir, { publicKeyPem: kp.publicKeyPem, now: MID_2026 });
    assert.equal(resDir.status, 'INVALID');
    assert.equal(resDir.ok, false);
  });
});
