'use strict';
/**
 * Signed pack licences (GT-C.6): an Ed25519 DSSE / in-toto statement naming one account and one
 * pack, issued with the one canonical helper (dsse-envelope.js, Doctrine #4). Verifiable offline
 * with the published public key. No key means not issued, never an unsigned stand-in.
 */
const { signDsseStatement, verifyDsseStatement, sha256Hex, safeHexEqual } = require('./dsse-envelope');

const PACK_LICENCE_PREDICATE_TYPE = 'urn:gatetest:pack-licence:v1';

/** @returns {object} DSSE envelope. Throws TypeError without a key or ids. */
function issuePackLicence({ accountScope, packId, subscriptionId = null, issuedAt = new Date().toISOString() }, privateKeyPem) {
  if (typeof accountScope !== 'string' || !accountScope.trim() || typeof packId !== 'string' || !packId.trim()) {
    throw new TypeError('accountScope and packId are required');
  }
  const predicate = { accountScope, packId, subscriptionId, issuedAt };
  return signDsseStatement(predicate, privateKeyPem, {
    predicateType: PACK_LICENCE_PREDICATE_TYPE,
    subjects: [{ name: `${accountScope}:${packId}`, digest: { sha256: sha256Hex(`${accountScope}\n${packId}\n${issuedAt}`) } }],
  });
}

function verifyPackLicenceWithKey(envelope, publicKeyPem, { accountScope, packId } = {}) {
  const r = verifyDsseStatement(envelope, publicKeyPem, { predicateType: PACK_LICENCE_PREDICATE_TYPE });
  if (!r.ok) return { ok: false, reason: r.reason, status: r.status };
  const pred = r.predicate;
  if (typeof pred.accountScope !== 'string' || !pred.accountScope.trim()) {
    return { ok: false, reason: 'pack licence missing accountScope', status: 'tampered' };
  }
  if (typeof pred.packId !== 'string' || !pred.packId.trim()) {
    return { ok: false, reason: 'pack licence missing packId', status: 'tampered' };
  }
  if (typeof pred.issuedAt !== 'string' || !pred.issuedAt.trim()) {
    return { ok: false, reason: 'pack licence missing issuedAt', status: 'tampered' };
  }
  const subjects = r.statement && Array.isArray(r.statement.subject) ? r.statement.subject : [];
  const subj = subjects.length === 1 ? subjects[0] : null;
  const expectedName = `${pred.accountScope}:${pred.packId}`;
  const expectedDigest = sha256Hex(`${pred.accountScope}\n${pred.packId}\n${pred.issuedAt}`);
  if (!subj || subj.name !== expectedName || !subj.digest || !safeHexEqual(subj.digest.sha256, expectedDigest)) {
    return { ok: false, reason: 'pack licence subject does not match predicate', status: 'tampered' };
  }
  if (accountScope !== undefined && pred.accountScope !== accountScope) {
    return { ok: false, reason: 'licence is for a different account or pack', status: 'tampered' };
  }
  if (packId !== undefined && pred.packId !== packId) {
    return { ok: false, reason: 'licence is for a different account or pack', status: 'tampered' };
  }
  return { ok: true, predicate: pred };
}

/**
 * Verify a signed DSSE pack licence against a single Ed25519 public key or a
 * rotation collection (Map / Array of public keys). When `accountScope` and/or
 * `packId` are provided, also requires an exact match; otherwise validates
 * signature, predicateType, non-empty accountScope/packId/issuedAt, and
 * canonical subject[0] name + sha256 binding.
 */
function verifyPackLicence(envelope, publicKeyOrKeys, opts = {}) {
  const keys = publicKeyOrKeys instanceof Map
    ? [...publicKeyOrKeys.values()]
    : (Array.isArray(publicKeyOrKeys) ? publicKeyOrKeys : null);
  if (!keys) return verifyPackLicenceWithKey(envelope, publicKeyOrKeys, opts);
  if (keys.length === 0) return { ok: false, reason: 'No Ed25519 public key provided', status: 'not-checked' };
  let lastFail = null;
  let specificFail = null;
  for (const pem of keys) {
    const res = verifyPackLicenceWithKey(envelope, pem, opts);
    if (res.ok) return res;
    lastFail = res;
    if (res.reason && !/^DSSE Ed25519 signature verification failed$|^Invalid public key:/.test(res.reason)) {
      specificFail = specificFail || res;
    }
  }
  return specificFail || lastFail;
}

module.exports = { PACK_LICENCE_PREDICATE_TYPE, issuePackLicence, verifyPackLicence };
