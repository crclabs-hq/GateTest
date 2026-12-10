'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { decodeStrictBase64, safeHexEqual, keyIdForPublicKey } = require('../src/core/dsse-envelope');
const cra = require('../src/core/cra-incident-dossier');
const nis2 = require('../src/core/nis2-readiness-audit');
const openapi = require('../src/core/openapi-security-auditor');
const pki = require('../src/core/pki-cert-auditor');
const release = require('../src/core/release-integrity-verifier');

const ROOT = path.resolve(__dirname, '..');
const TARGETS = Object.freeze([
  'src/core/cra-incident-dossier.js',
  'src/core/nis2-readiness-audit.js',
  'src/core/openapi-security-auditor.js',
  'src/core/pki-cert-auditor.js',
  'src/core/release-integrity-verifier.js',
]);

function walkJs(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJs(full, out);
    else if (ent.isFile() && ent.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function genEd25519() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKey, privateKey, keyId: keyIdForPublicKey(publicKey) };
}

function makeNonCanonicalB64(validB64) {
  // Replace last base64 char before '==' (or append non-canonical 2-char block 'AB==')
  if (validB64.endsWith('==')) {
    const idx = validB64.length - 3;
    const ch = validB64[idx];
    const alt = ch === 'A' ? 'B' : 'A';
    return `${validB64.slice(0, idx)}${alt}==`;
  }
  return 'AB==';
}

describe('[GT-S.0] Final 5 decodeStrictBase64 + 2 safeHexEqual stragglers unified onto dsse-envelope.js', () => {
  it('monotonic anti-accretion: zero local function decodeStrictBase64 or function safeHexEqual outside src/core/dsse-envelope.js', () => {
    const files = [
      ...walkJs(path.join(ROOT, 'src', 'core')),
      ...walkJs(path.join(ROOT, 'src', 'modules')),
    ];
    const offenders = [];
    for (const full of files) {
      const rel = path.relative(ROOT, full).split(path.sep).join('/');
      if (rel === 'src/core/dsse-envelope.js') continue;
      const src = fs.readFileSync(full, 'utf8');
      if (/\bfunction\s+decodeStrictBase64\s*\(/.test(src)) offenders.push(`${rel}:decodeStrictBase64`);
      if (/\bfunction\s+safeHexEqual\s*\(/.test(src)) offenders.push(`${rel}:safeHexEqual`);
    }
    assert.deepEqual(offenders, [], `Found duplicate local DSSE helper definitions: ${offenders.join(', ')}`);

    for (const rel of TARGETS) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/dsse-envelope['"]\)/, `${rel} must import ./dsse-envelope`);
      assert.equal(src.includes('STRICT_B64_RE'), false, `${rel} must not redefine STRICT_B64_RE`);
      assert.equal(/\bfunction\s+safeStrEqual\s*\(/.test(src), false, `${rel} must not define safeStrEqual`);
    }
  });

  it('canonical decodeStrictBase64 & safeHexEqual edge cases', () => {
    assert.deepEqual(decodeStrictBase64(Buffer.from('ok').toString('base64')), Buffer.from('ok'));
    for (const bad of ['', '   ', null, undefined, 123, 'abc', 'AB==', ' YWJj', 'YWJj\n', 'YW=j', 'YWJj===']) {
      assert.equal(decodeStrictBase64(bad), null, `expected null for ${String(bad)}`);
    }
    const hex = '0123456789abcdef'.repeat(4);
    assert.equal(safeHexEqual(hex, hex), true);
    assert.equal(safeHexEqual(hex, hex.toUpperCase()), true);
    assert.equal(safeHexEqual(hex, 'f'.repeat(64)), false);
    for (const [a, b] of [['', ''], ['abc', 'abc'], ['zzzz', 'zzzz'], [null, hex], [hex, 42]]) {
      assert.equal(safeHexEqual(a, b), false);
    }
  });

  it('cra-incident-dossier & openapi-security-auditor: base64 strictness and lowercase-hex keyid/subject parity', () => {
    const kp = genEd25519();
    const craBuilt = cra.buildCraIncidentDossier({
      stage: 'early-warning-24h',
      product: { name: 'gw', version: '1.0.0', vendor: 'Acme' },
      incident: { id: 'INC-1', detectedAtIso: '2026-06-15T10:00:00Z', activelyExploited: false, summary: 'test' },
    }, { privateKeyPem: kp.privateKey, generatedAt: '2026-06-15T11:00:00Z' });
    assert.equal(cra.verifyCraIncidentDossier(craBuilt.dsse, kp.publicKey).ok, true);

    const apiSpec = {
      openapi: '3.1.0',
      servers: [{ url: 'https://api.example.invalid' }],
      security: [{ bearerAuth: [] }],
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
      paths: { '/v1/items': { post: { responses: { 201: { description: 'OK' }, 401: { description: 'Unauth' } } } } },
    };
    const apiBuilt = openapi.auditOpenApiSpec(apiSpec, { signKeyPem: kp.privateKey, issuedAt: '2026-06-15T11:00:00Z' });
    assert.equal(openapi.verifyOpenApiAuditDsse(apiBuilt.dsse, kp.publicKey).ok, true);

    for (const [name, env, verify] of [
      ['cra', craBuilt.dsse, cra.verifyCraIncidentDossier],
      ['openapi', apiBuilt.dsse, openapi.verifyOpenApiAuditDsse],
    ]) {
      assert.equal(verify({ ...env, payload: '' }, kp.publicKey).ok, false, `${name}: empty payload`);
      assert.equal(verify({ ...env, payload: `${env.payload}\n` }, kp.publicKey).ok, false, `${name}: padded payload`);
      assert.equal(verify({ ...env, payload: makeNonCanonicalB64(env.payload) }, kp.publicKey).ok, false, `${name}: non-canonical payload`);
      assert.equal(verify({ ...env, signatures: [{ ...env.signatures[0], sig: ` ${env.signatures[0].sig}` }] }, kp.publicKey).ok, false, `${name}: padded sig`);
      assert.equal(verify({ ...env, signatures: [{ ...env.signatures[0], sig: 'AB==' }] }, kp.publicKey).ok, false, `${name}: non-canonical sig`);
      assert.equal(verify({ ...env, signatures: [{ ...env.signatures[0], keyid: kp.keyId.toUpperCase() }] }, kp.publicKey).ok, false, `${name}: uppercase keyid rejected`);
      assert.equal(verify({ ...env, signatures: [{ ...env.signatures[0], keyid: 'not-hex-keyid' }] }, kp.publicKey).ok, false, `${name}: non-hex keyid rejected`);
      assert.equal(verify({ ...env, signatures: [{ ...env.signatures[0], keyid: '0'.repeat(64) }] }, kp.publicKey).ok, false, `${name}: mismatched keyid rejected`);
    }

    // CRA uppercase subjectSha rejected (preserves exact SHA256_HEX_RE / UTF-8 parity)
    const stmt = JSON.parse(Buffer.from(craBuilt.dsse.payload, 'base64').toString('utf8'));
    stmt.subject[0].digest.sha256 = stmt.subject[0].digest.sha256.toUpperCase();
    const upperPayload = Buffer.from(JSON.stringify(stmt), 'utf8');
    const pae = Buffer.concat([
      Buffer.from(`DSSEv1 ${craBuilt.dsse.payloadType.length} `, 'ascii'),
      Buffer.from(craBuilt.dsse.payloadType, 'utf8'),
      Buffer.from(` ${upperPayload.length} `, 'ascii'),
      upperPayload,
    ]);
    const upperSig = crypto.sign(null, pae, crypto.createPrivateKey(kp.privateKey)).toString('base64');
    const upperSubEnv = { payloadType: craBuilt.dsse.payloadType, payload: upperPayload.toString('base64'), signatures: [{ keyid: kp.keyId, sig: upperSig }] };
    assert.equal(cra.verifyCraIncidentDossier(upperSubEnv, kp.publicKey).ok, false);
  });

  it('nis2-readiness-audit & pki-cert-auditor: base64 strictness and custom keyId parity', () => {
    const kp = genEd25519();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s0-final5-np-'));
    try {
      const nisDir = path.join(tmp, 'nis2');
      fs.mkdirSync(nisDir);
      fs.writeFileSync(path.join(nisDir, 'nis2.json'), JSON.stringify({
        entityType: 'essential', earlyWarningHours: 24, incidentNotificationHours: 72, finalReportDays: 30,
        mfaRequired: true, phishingResistantAdminMfa: true, sbomRequired: true, supplierAssessmentIntervalDays: 180,
        minTlsVersion: '1.3', encryptionAtRest: true, keyRotationDays: 90, lastManagementTrainingAt: '2026-09-01T00:00:00Z',
      }));
      const nisRep = nis2.auditNis2Readiness(nisDir, { now: '2026-11-28T00:00:00Z' });
      const nisEnv = nis2.signNis2Envelope(nisRep, kp.privateKey, 'nis2-custom-key');
      assert.equal(nis2.verifyNis2Envelope(nisEnv, kp.publicKey, { expectedKeyId: 'nis2-custom-key' }).ok, true);
      assert.equal(nis2.verifyNis2Envelope(nisEnv, kp.publicKey, { expectedKeyId: 'other-key' }).ok, false);

      const jwksPath = path.join(tmp, 'pub.jwks.json');
      const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      fs.writeFileSync(jwksPath, JSON.stringify({ keys: [{ ...rsa.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] }));
      const pkiRep = pki.auditPki({ files: [jwksPath], now: '2026-11-28T00:00:00Z' });
      const pkiEnv = pki.signPkiAuditReport(pkiRep, kp.privateKey, 'pki-custom-key');
      assert.equal(pki.verifyPkiAuditEnvelope(pkiEnv, kp.publicKey, { expectedKeyId: 'pki-custom-key' }).ok, true);
      assert.equal(pki.verifyPkiAuditEnvelope(pkiEnv, kp.publicKey, { expectedKeyId: 'other-key' }).ok, false);

      for (const [name, env, verify] of [
        ['nis2', nisEnv, nis2.verifyNis2Envelope],
        ['pki', pkiEnv, pki.verifyPkiAuditEnvelope],
      ]) {
        assert.equal(verify({ ...env, payload: '' }, kp.publicKey).ok, false, `${name}: empty payload`);
        assert.equal(verify({ ...env, payload: `${env.payload} ` }, kp.publicKey).ok, false, `${name}: padded payload`);
        assert.equal(verify({ ...env, payload: 'AB==' }, kp.publicKey).ok, false, `${name}: non-canonical payload`);
        assert.equal(verify({ ...env, signatures: [{ ...env.signatures[0], sig: `${env.signatures[0].sig}\n` }] }, kp.publicKey).ok, false, `${name}: padded sig`);
        assert.equal(verify({ ...env, signatures: [{ ...env.signatures[0], sig: 'AB==' }] }, kp.publicKey).ok, false, `${name}: non-canonical sig`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('release-integrity-verifier: trimmed detached base64 sig, case-insensitive hex parity, and symlink safety', () => {
    const kp = genEd25519();
    const payload = Buffer.from('release-binary-v1\n', 'utf8');
    const manifestText = release.buildSha256SumsManifest({ 'dist/app.tgz': payload });
    const sigB64 = crypto.sign(null, Buffer.from(manifestText, 'utf8'), kp.privateKey).toString('base64');

    // Detached signature with trailing newline/whitespace still passes (exact parity with prior trim())
    const trimmedOk = release.verifySignedSha256Sums({
      manifestText,
      signatureBase64: `  ${sigB64}\n`,
      publicKeyPem: kp.publicKey,
      actualFiles: { 'dist/app.tgz': payload },
    });
    assert.equal(trimmedOk.status, 'PASSED');

    // Uppercase hex digest in SHA256SUMS and descriptor passes via case-insensitive canonical safeHexEqual
    const upperManifest = manifestText.replace(/^[0-9a-f]{64}/, (h) => h.toUpperCase());
    const upperSig = crypto.sign(null, Buffer.from(upperManifest, 'utf8'), kp.privateKey).toString('base64');
    const upperOk = release.verifySignedSha256Sums({
      manifestText: upperManifest,
      signatureBase64: upperSig,
      publicKeyPem: kp.publicKey,
      actualFiles: { 'dist/app.tgz': { sha256: release.sha256Hex(payload).toUpperCase() } },
    });
    assert.equal(upperOk.status, 'PASSED');

    // Non-canonical base64, internal whitespace, and invalid padding fail closed as BLOCKED
    for (const badSig of ['AB==', `${sigB64.slice(0, 10)} ${sigB64.slice(10)}`, `${sigB64}=`, 'not-base64!']) {
      const bad = release.verifySignedSha256Sums({
        manifestText,
        signatureBase64: badSig,
        publicKeyPem: kp.publicKey,
        actualFiles: { 'dist/app.tgz': payload },
      });
      assert.equal(bad.status, 'BLOCKED');
      assert.ok(bad.violations.some((v) => v.code === 'malformed-signature'));
    }

    // Empty/whitespace-only signature returns NOT CHECKED
    assert.equal(release.verifySignedSha256Sums({
      manifestText,
      signatureBase64: '   \n',
      publicKeyPem: kp.publicKey,
      actualFiles: { 'dist/app.tgz': payload },
    }).status, 'NOT CHECKED');

    // Symlinked artifact is refused fail-closed via safe-fs readRegularFileNoFollow
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s0-final5-rel-'));
    try {
      const realFile = path.join(tmp, 'real.tgz');
      const linkFile = path.join(tmp, 'link.tgz');
      fs.writeFileSync(realFile, payload);
      fs.symlinkSync(realFile, linkFile);
      const symRes = release.verifySignedSha256Sums({
        manifestText,
        signatureBase64: sigB64,
        publicKeyPem: kp.publicKey,
        actualFiles: { 'dist/app.tgz': { filePath: linkFile, rootDir: tmp } },
      });
      assert.equal(symRes.status, 'NOT CHECKED');
      assert.ok(symRes.violations.some((v) => v.code === 'artifact-unreadable'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
