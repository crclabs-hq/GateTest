// Ed25519 DSSE signing and verification of the appliance release manifest, plus the constant-time
// and strict-base64 helpers they rely on. Split out of package-sovereign-appliance.mjs so the packager
// stays one reviewable file; behaviour is unchanged.
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('../../src/core/merge-attestation');
const { canonicalJson } = require('../../src/core/report-provenance');

export const APPLIANCE_PREDICATE_TYPE = 'https://gatetest.io/attestations/airgap-appliance-release/v1';

const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
export const capabilitiesDigest = (caps) => sha256Hex(Buffer.from(canonicalJson(caps || {}), 'utf8'));


export function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

export function signManifestEnvelope(manifest, manifestSha256, sha256sumsDigest, privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 key, got "${privKey.asymmetricKeyType}"`);
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: 'release-manifest.json', digest: { sha256: manifestSha256 } }, { name: 'SHA256SUMS', digest: { sha256: sha256sumsDigest } }],
    predicateType: APPLIANCE_PREDICATE_TYPE,
    predicate: {
      schemaVersion: manifest.schemaVersion,
      version: manifest.version,
      fileCount: manifest.fileCount,
      totalBytes: manifest.totalBytes,
      sha256sumsDigest,
      manifestSha256,
      applianceCapabilities: manifest.applianceCapabilities,
    },
  };
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { keyId: keyid, envelope: { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] } };
}

export function verifyManifestEnvelope(envelope, publicKeyPem, expected) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return { ok: false, reason: 'DSSE envelope is not a JSON object' };
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return { ok: false, reason: `Unsupported DSSE payloadType "${envelope.payloadType}"` };
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return { ok: false, reason: 'DSSE envelope payload is not valid canonical base64' };
  if (!Array.isArray(envelope.signatures) || !envelope.signatures.length) return { ok: false, reason: 'DSSE envelope has no signatures' };
  let pubKey;
  let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return { ok: false, reason: `Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"` };
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return { ok: false, reason: `Invalid Ed25519 public key: ${err.message}` }; }
  const matching = envelope.signatures.filter((s) => s && typeof s === 'object' && safeHexEqual(s.keyid, expectedKeyId));
  if (!matching.length) return { ok: false, reason: `DSSE signature keyid mismatch for trusted key "${expectedKeyId}"` };
  const pae = dssePae(envelope.payloadType, payloadBuf);
  if (!matching.some((e) => { const b = decodeStrictBase64(e.sig); return Boolean(b && b.length === 64 && crypto.verify(null, pae, pubKey, b)); })) return { ok: false, reason: 'DSSE Ed25519 signature invalid' };
  let stmt;
  try { stmt = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return { ok: false, reason: `Invalid DSSE payload JSON: ${err.message}` }; }
  if (!stmt || stmt._type !== IN_TOTO_STATEMENT_TYPE || stmt.predicateType !== APPLIANCE_PREDICATE_TYPE) return { ok: false, reason: 'DSSE statement _type or predicateType mismatch' };
  const subjects = Array.isArray(stmt.subject) ? stmt.subject : [];
  const mSub = subjects.find((s) => s && s.name === 'release-manifest.json');
  const sSub = subjects.find((s) => s && s.name === 'SHA256SUMS');
  const pred = stmt.predicate;
  if (!mSub || !safeHexEqual(mSub.digest && mSub.digest.sha256, expected.manifestSha256)
    || !sSub || !safeHexEqual(sSub.digest && sSub.digest.sha256, expected.sha256sumsDigest)
    || !pred || !safeHexEqual(pred.manifestSha256, expected.manifestSha256)
    || !safeHexEqual(pred.sha256sumsDigest, expected.sha256sumsDigest)
    || pred.fileCount !== expected.fileCount || pred.version !== expected.version) return { ok: false, reason: 'DSSE statement digests or metadata mismatch' };
  if (pred.applianceCapabilities !== undefined && !safeHexEqual(capabilitiesDigest(pred.applianceCapabilities), capabilitiesDigest(expected.applianceCapabilities))) {
    return { ok: false, reason: 'DSSE statement applianceCapabilities mismatch' };
  }
  return { ok: true, keyId: expectedKeyId, predicateType: stmt.predicateType };
}
