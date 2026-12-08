'use strict';

/**
 * Canonical Ed25519 DSSE v1 + in-toto Statement v1 envelope helper (Doctrine #4).
 * Zero external dependencies, strict RFC 4648 base64, constant-time hex compare,
 * deterministic sorted-key JSON, and Three-State Honesty ('verified' | 'tampered' | 'not-checked').
 */

const crypto = require('node:crypto');

const DSSE_PAYLOAD_TYPE = 'application/vnd.in-toto+json';
const IN_TOTO_STATEMENT_TYPE = 'https://in-toto.io/Statement/v1';
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const HEX_RE = /^[0-9a-fA-F]+$/;

const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length || a.length % 2 !== 0 || !HEX_RE.test(a) || !HEX_RE.test(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function decodeStrictBase64(value) {
  if (typeof value !== 'string' || !value || value.length % 4 !== 0 || !STRICT_B64_RE.test(value)) return null;
  const buf = Buffer.from(value, 'base64');
  return buf.toString('base64') === value ? buf : null;
}

function dssePae(payloadType, payloadBuf) {
  if (typeof payloadType !== 'string' || !payloadType) throw new TypeError('DSSE payloadType must be a non-empty string');
  const ptBuf = Buffer.from(payloadType, 'utf8');
  const bodyBuf = Buffer.isBuffer(payloadBuf) ? payloadBuf : (payloadBuf instanceof Uint8Array ? Buffer.from(payloadBuf) : Buffer.from(String(payloadBuf), 'utf8'));
  return Buffer.concat([Buffer.from(`DSSEv1 ${ptBuf.length} `, 'ascii'), ptBuf, Buffer.from(` ${bodyBuf.length} `, 'ascii'), bodyBuf]);
}

const toPublicKey = (pubKey) => (pubKey && typeof pubKey === 'object' && pubKey.type === 'public' ? pubKey : crypto.createPublicKey(pubKey));
const keyIdForPublicKey = (pubKey) => sha256Hex(toPublicKey(pubKey).export({ type: 'spki', format: 'der' }));

function defaultSubjects(report, predicate, defaultName) {
  const items = Array.isArray(report.audited) && report.audited.length ? report.audited
    : (Array.isArray(report.files) && report.files.length ? report.files : null);
  if (items && items.every((x) => isPlainObj(x) && typeof x.path === 'string' && typeof x.sha256 === 'string')) {
    return items.map((x) => ({ name: x.path, digest: { sha256: x.sha256 } }));
  }
  const name = (typeof report.target === 'string' && report.target) || defaultName || 'report';
  return [{ name, digest: { sha256: sha256Hex(canonicalJson(predicate)) } }];
}

function signDsseStatement(report, privateKeyPem, opts = {}) {
  if (!isPlainObj(report)) throw new TypeError('report must be an object');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  if (typeof opts.predicateType !== 'string' || !opts.predicateType) throw new TypeError('predicateType is required');
  const privKey = typeof privateKeyPem === 'object' && privateKeyPem.type === 'private' ? privateKeyPem : crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 private key, got ${privKey.asymmetricKeyType}`);
  const predicate = typeof opts.buildPredicate === 'function' ? opts.buildPredicate(report) : (opts.predicate !== undefined ? opts.predicate : report);
  const subject = typeof opts.buildSubjects === 'function'
    ? opts.buildSubjects(report, predicate)
    : (Array.isArray(opts.subjects) && opts.subjects.length ? opts.subjects : defaultSubjects(report, predicate, opts.defaultSubjectName));
  const payloadType = opts.payloadType || DSSE_PAYLOAD_TYPE;
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject, predicateType: opts.predicateType, predicate }), 'utf8');
  const keyid = (typeof opts.keyId === 'string' && opts.keyId) ? opts.keyId : keyIdForPublicKey(crypto.createPublicKey(privKey));
  return { payloadType, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(payloadType, payloadBuf), privKey).toString('base64') }] };
}

function verifyDsseStatement(envelope, publicKeyPem, opts = {}) {
  const fail = (reason, status = 'tampered') => ({ ok: false, valid: false, verified: false, status, reason });
  if (!isPlainObj(envelope)) return fail('Invalid DSSE envelope');
  if (!publicKeyPem) return fail('No Ed25519 public key provided', 'not-checked');
  const expectedPayloadType = opts.expectedPayloadType || DSSE_PAYLOAD_TYPE;
  if (envelope.payloadType !== expectedPayloadType) return fail(`Unsupported payloadType: ${envelope.payloadType}`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('Malformed base64 DSSE payload');
  if (!Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('Missing DSSE signatures');

  let pubKey;
  let expectedKeyId;
  try {
    pubKey = toPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got ${pubKey.asymmetricKeyType}`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) {
    return fail(`Invalid public key: ${err.message}`);
  }

  const requireKeyIdMatch = opts.requireKeyIdMatch !== false;
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const matched = envelope.signatures.find((entry) => {
    if (!isPlainObj(entry) || (requireKeyIdMatch && !safeHexEqual(entry.keyid, expectedKeyId))) return false;
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) return false;
    try { return crypto.verify(null, pae, pubKey, sigBuf); } catch { return false; /* error-ok: invalid signature rejected */ }
  });
  if (!matched) return fail('DSSE Ed25519 signature verification failed');

  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!isPlainObj(statement) || statement._type !== IN_TOTO_STATEMENT_TYPE) return fail('Invalid in-toto Statement v1 _type');
  if (!Array.isArray(statement.subject) || !statement.subject.length) return fail('Statement missing subject array');
  if (opts.predicateType ? statement.predicateType !== opts.predicateType : (typeof statement.predicateType !== 'string' || !statement.predicateType)) {
    return fail(`Unexpected predicateType: ${statement.predicateType}`);
  }
  if (!isPlainObj(statement.predicate)) return fail('Statement missing predicate object');
  if (opts.requireStatus && typeof statement.predicate.status !== 'string') return fail('Statement missing audit status');

  const keyId = (typeof matched.keyid === 'string' && matched.keyid) ? matched.keyid : expectedKeyId;
  return { ok: true, valid: true, verified: true, status: 'verified', keyId, keyid: keyId, statement, predicate: statement.predicate, report: statement.predicate };
}

module.exports = {
  DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE,
  canonicalJson, sha256Hex, safeHexEqual, decodeStrictBase64, dssePae, keyIdForPublicKey,
  signDsseStatement, verifyDsseStatement,
};
