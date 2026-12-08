'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const dsse = require('../src/core/dsse-envelope');
const { canonicalJson: provenanceCanonicalJson } = require('../src/core/report-provenance');
const { dssePae: mergeDssePae, keyIdForPublicKey: mergeKeyId } = require('../src/core/merge-attestation');

const ROOT = path.resolve(__dirname, '..');
const PRED = 'https://gatetest.io/schemas/canonical-dsse-test/v1';
const MIGRATED = Object.freeze([
  'src/core/artifact-signing-policy-auditor.js',
  'src/core/broker-cache-posture-auditor.js',
  'src/core/cbom-pqc-auditor.js',
  'src/core/ci-runner-sandbox-auditor.js',
  'src/core/cloud-iam-policy-auditor.js',
  'src/core/container-runtime-auditor.js',
  'src/core/data-retention-policy-auditor.js',
  'src/core/dns-email-posture-auditor.js',
  'src/core/firewall-perimeter-auditor.js',
  'src/core/forensic-ir-packager.js',
]);

const genEd25519 = () => crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

describe('[GT-S.0] canonical src/core/dsse-envelope.js', () => {
  it('positive controls: Ed25519 sign/verify, deterministic canonicalJson, PAE, keyId, and safeHexEqual', () => {
    const kp = genEd25519();
    const objA = { z: 1, a: { c: 3, b: [2, undefined, { y: 'ok', x: 0 }], drop: undefined } };
    const objB = { a: { b: [2, undefined, { x: 0, y: 'ok' }], c: 3 }, z: 1 };
    assert.equal(dsse.canonicalJson(objA), dsse.canonicalJson(objB));
    assert.equal(dsse.canonicalJson(objA), provenanceCanonicalJson(objA));
    assert.equal(dsse.keyIdForPublicKey(kp.publicKey), mergeKeyId(kp.publicKey));

    // UTF-8 byte-length PAE parity (multi-byte payload)
    const utf8Body = Buffer.from('{"ok":"café"}', 'utf8');
    assert.deepEqual(dsse.dssePae(dsse.DSSE_PAYLOAD_TYPE, utf8Body), mergeDssePae(dsse.DSSE_PAYLOAD_TYPE, utf8Body));
    assert.ok(dsse.dssePae(dsse.DSSE_PAYLOAD_TYPE, utf8Body).toString('utf8').startsWith(`DSSEv1 ${Buffer.byteLength(dsse.DSSE_PAYLOAD_TYPE)} ${dsse.DSSE_PAYLOAD_TYPE} ${utf8Body.length} `));

    // safeHexEqual positive & negative controls
    const h = dsse.sha256Hex('gatetest');
    assert.equal(dsse.safeHexEqual(h, h), true);
    assert.equal(dsse.safeHexEqual(h, h.toUpperCase()), true);
    for (const [a, b] of [[h, '0'.repeat(64)], [h, h.slice(0, 62)], ['abc', 'abc'], ['', ''], ['zz', 'zz'], [null, h], [h, 123]]) {
      assert.equal(dsse.safeHexEqual(a, b), false, `safeHexEqual(${String(a)}, ${String(b)}) must fail closed`);
    }

    const report = { status: 'PASSED', target: 'sample-repo', audited: [{ path: 'a.json', sha256: h }] };
    const env = dsse.signDsseStatement(report, kp.privateKey, { predicateType: PRED });
    assert.equal(env.payloadType, dsse.DSSE_PAYLOAD_TYPE);
    const ver = dsse.verifyDsseStatement(env, kp.publicKey, { predicateType: PRED, requireStatus: true });
    assert.equal(ver.valid, true);
    assert.equal(ver.ok, true);
    assert.equal(ver.status, 'verified');
    assert.equal(ver.keyId, dsse.keyIdForPublicKey(kp.publicKey));
    assert.equal(ver.statement._type, dsse.IN_TOTO_STATEMENT_TYPE);
    assert.equal(ver.statement.predicateType, PRED);
    assert.deepEqual(ver.statement.subject, [{ name: 'a.json', digest: { sha256: h } }]);
  });

  it('hostile negative controls: tamper, wrong payloadType/predicateType/key, RSA key, bad base64/sig, missing key, non-plain envelopes', () => {
    const kp1 = genEd25519();
    const kp2 = genEd25519();
    const rsa = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const report = { status: 'PASSED', target: 'demo', findings: [] };
    const env = dsse.signDsseStatement(report, kp1.privateKey, { predicateType: PRED });

    // Missing public key -> Three-State Honesty 'not-checked'
    const noKey = dsse.verifyDsseStatement(env, null, { predicateType: PRED });
    assert.equal(noKey.valid, false);
    assert.equal(noKey.status, 'not-checked');

    // Tampered payload byte
    const payloadBytes = Buffer.from(env.payload, 'base64');
    payloadBytes[payloadBytes.length - 2] ^= 0x01;
    assert.equal(dsse.verifyDsseStatement({ ...env, payload: payloadBytes.toString('base64') }, kp1.publicKey, { predicateType: PRED }).valid, false);

    // Swapped payloadType & wrong predicateType & wrong Ed25519 key
    assert.equal(dsse.verifyDsseStatement({ ...env, payloadType: 'application/json' }, kp1.publicKey, { predicateType: PRED }).valid, false);
    assert.equal(dsse.verifyDsseStatement(env, kp1.publicKey, { predicateType: 'https://gatetest.io/schemas/other/v1' }).valid, false);
    assert.equal(dsse.verifyDsseStatement(env, kp2.publicKey, { predicateType: PRED }).valid, false);

    // Non-Ed25519 RSA key rejected for both sign and verify; malformed PEM rejected
    assert.throws(() => dsse.signDsseStatement(report, rsa.privateKey, { predicateType: PRED }), /ed25519/i);
    assert.equal(dsse.verifyDsseStatement(env, rsa.publicKey, { predicateType: PRED }).valid, false);
    assert.equal(dsse.verifyDsseStatement(env, '-----BEGIN PUBLIC KEY-----\nBAD\n-----END PUBLIC KEY-----', { predicateType: PRED }).valid, false);

    // Strict RFC 4648 base64: reject non-canonical trailing bits ('AB=='), whitespace, bad mod 4, invalid chars, empty, non-string
    for (const bad of ['', '   ', 'AAA', 'AAAA\n', 'AA AA', '====', 'AB==', 'YQ==\r\n', '----', null, undefined, 42]) {
      assert.equal(dsse.decodeStrictBase64(bad), null, `decodeStrictBase64(${JSON.stringify(bad)}) must reject`);
    }
    assert.equal(dsse.verifyDsseStatement({ ...env, payload: `${env.payload}\n` }, kp1.publicKey, { predicateType: PRED }).valid, false);

    // Truncated / 63-byte / 65-byte signatures & empty signatures array rejected
    const kid = env.signatures[0].keyid;
    assert.equal(dsse.verifyDsseStatement({ ...env, signatures: [] }, kp1.publicKey, { predicateType: PRED }).valid, false);
    for (const len of [0, 32, 63, 65]) {
      const sig = Buffer.alloc(len, 1).toString('base64');
      assert.equal(dsse.verifyDsseStatement({ ...env, signatures: [{ keyid: kid, sig }] }, kp1.publicKey, { predicateType: PRED }).valid, false);
    }

    // Prototype / array / null / primitive envelopes rejected
    const protoEnv = Object.create(env);
    for (const badEnv of [null, undefined, [], 'str', 123, new Date(), protoEnv]) {
      const r = dsse.verifyDsseStatement(badEnv, kp1.publicKey, { predicateType: PRED });
      assert.equal(r.valid, false);
      assert.equal(r.status, 'tampered');
    }
  });

  it('migrated Wave-1 auditors round-trip real Ed25519 signatures and have zero local DSSE duplicates', () => {
    const kp = genEd25519();
    const fp = require('../src/core/firewall-perimeter-auditor');
    const summary = { filesAudited: 1, terraformRules: 1, hostFirewalls: 0, jsonPolicies: 0, blocking: 0, advisory: 0 };
    const digestSha256 = dsse.sha256Hex(dsse.canonicalJson({ predicateType: fp.PREDICATE_TYPE, status: 'PASSED', summary, findings: [], notChecked: [] }));
    const fwEnv = fp.signDsse({ target: 'fw', status: 'PASSED', summary, findings: [], notChecked: [], digestSha256 }, kp.privateKey);
    assert.equal(fp.verifyDsse(fwEnv, kp.publicKey).valid, true);

    const art = require('../src/core/artifact-signing-policy-auditor');
    const artEnv = art.signDsse({ target: 'art', status: 'PASSED', audited: [] }, kp.privateKey, 'custom-kid');
    const artVer = art.verifyDsse(artEnv, kp.publicKey);
    assert.equal(artVer.ok, true);
    assert.equal(artVer.keyId, 'custom-kid');

    const forbidden = [
      /\bfunction\s+signDsse\s*\(/,
      /\bfunction\s+verifyDsse\s*\(/,
      /\bfunction\s+decodeStrictBase64\s*\(/,
      /\bfunction\s+dssePae\s*\(/,
    ];
    for (const rel of MIGRATED) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/dsse-envelope['"]\)/, `${rel} must import ./dsse-envelope`);
      for (const re of forbidden) assert.equal(re.test(src), false, `${rel} must not define ${re}`);
    }
  });
});
