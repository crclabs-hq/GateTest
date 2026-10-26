'use strict';

/**
 * GateTest Ops app — request signatures for state-changing actions.
 *
 * The phone signs, with its Secure Enclave P-256 key, the UTF-8 string
 *
 *   METHOD \n PATH \n TIMESTAMP \n NONCE \n hex(sha256(rawBody))
 *
 * where PATH is the request pathname as the server sees it (no query string),
 * TIMESTAMP is unix seconds, NONCE is base64url of 16 random bytes, and the
 * signature is base64 DER ECDSA over SHA-256. This module is pure: it holds
 * the one definition of that string and the checks around it. Nonce
 * single-use is enforced by the caller against the database.
 */

const crypto = require('node:crypto');
const { MAX_SKEW_SECONDS } = require('./config');

const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;

function canonicalString({ method, path, timestamp, nonce, rawBody }) {
  const bodyHash = crypto.createHash('sha256').update(rawBody || '').digest('hex');
  return `${String(method).toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`;
}

/** { ok:true } or { ok:false, reason } — reasons are for logs and tests, not for the client. */
function checkFreshness(timestamp, nonce, now = new Date()) {
  if (!/^\d{9,12}$/.test(String(timestamp || ''))) return { ok: false, reason: 'bad_timestamp' };
  if (!NONCE_RE.test(String(nonce || ''))) return { ok: false, reason: 'bad_nonce' };
  const skew = Math.abs(Math.floor(now.getTime() / 1000) - Number(timestamp));
  return skew > MAX_SKEW_SECONDS ? { ok: false, reason: 'clock_skew' } : { ok: true };
}

/** Verify the signature with the device's stored public key (base64 SPKI DER). */
function verifySignature({ publicKey, signature, method, path, timestamp, nonce, rawBody }) {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
    const data = Buffer.from(canonicalString({ method, path, timestamp, nonce, rawBody }), 'utf8');
    return crypto.verify('sha256', data, { key, dsaEncoding: 'der' }, Buffer.from(String(signature || ''), 'base64'));
  } catch {
    return false;
  }
}

module.exports = { canonicalString, checkFreshness, verifySignature, NONCE_RE };
