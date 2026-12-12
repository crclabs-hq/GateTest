'use strict';
/**
 * Signed pack licences (GT-C.6): an Ed25519 DSSE / in-toto statement naming one account and one
 * pack, issued with the one canonical helper (dsse-envelope.js, Doctrine #4). Verifiable offline
 * with the published public key. No key means not issued, never an unsigned stand-in.
 */
const { signDsseStatement, verifyDsseStatement } = require('./dsse-envelope');

const PACK_LICENCE_PREDICATE_TYPE = 'urn:gatetest:pack-licence:v1';

/** @returns {object} DSSE envelope. Throws TypeError without a key or ids. */
function issuePackLicence({ accountScope, packId, subscriptionId = null, issuedAt = new Date().toISOString() }, privateKeyPem) {
  if (!accountScope || !packId) throw new TypeError('accountScope and packId are required');
  const predicate = { accountScope, packId, subscriptionId, issuedAt };
  return signDsseStatement(predicate, privateKeyPem, {
    predicateType: PACK_LICENCE_PREDICATE_TYPE,
    subjects: [{ name: `${accountScope}:${packId}`, digest: { sha256: require('./dsse-envelope').sha256Hex(`${accountScope}\n${packId}\n${issuedAt}`) } }],
  });
}

/** Verified licence for exactly this account and pack, else { ok: false, reason }. */
function verifyPackLicence(envelope, publicKeyPem, { accountScope, packId } = {}) {
  const r = verifyDsseStatement(envelope, publicKeyPem, { predicateType: PACK_LICENCE_PREDICATE_TYPE });
  if (!r.ok) return { ok: false, reason: r.reason, status: r.status };
  if (r.predicate.accountScope !== accountScope || r.predicate.packId !== packId) {
    return { ok: false, reason: 'licence is for a different account or pack', status: 'tampered' };
  }
  return { ok: true, predicate: r.predicate };
}

module.exports = { PACK_LICENCE_PREDICATE_TYPE, issuePackLicence, verifyPackLicence };
