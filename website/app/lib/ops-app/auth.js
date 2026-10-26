'use strict';

/**
 * GateTest Ops app — who is calling, and are they allowed to do this?
 *
 * Reads need `Authorization: Bearer <deviceToken>`. Signed actions also need
 * X-GT-Timestamp / X-GT-Nonce / X-GT-Signature (signature.js). The checks run
 * in this order, and a nonce is claimed only AFTER the signature verifies, so
 * a stranger cannot burn a real device's nonces:
 *
 *   1. bearer token known, unrevoked, unexpired            -> else 401
 *   2. (signed) headers present, timestamp fresh           -> else 403
 *   3. (signed) signature verifies with the device's key   -> else 403
 *   4. (signed) nonce never seen before for this device    -> else 403
 *
 * Result is { ok:true, device } or { ok:false, status, error, code } where
 * `error` is the body the client sees. Nothing here ever echoes a token or key.
 */

const store = require('./device-store');
const { checkFreshness, verifySignature } = require('./signature');

const refuse = (status, code, error) => ({ ok: false, status, code, error });

function bearerOf(headers) {
  const h = headers.get('authorization') || '';
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m ? m[1] : '';
}

async function authenticate({ sql, headers, method, path, rawBody = '', signed = false, now = new Date() }) {
  let device;
  try {
    device = await store.authenticateToken(sql, bearerOf(headers), now);
  } catch {
    return refuse(503, 'store_unavailable', 'store unavailable');
  }
  if (!device) return refuse(401, 'unauthorized', 'unauthorized');
  if (!signed) return { ok: true, device };

  const timestamp = headers.get('x-gt-timestamp') || '';
  const nonce = headers.get('x-gt-nonce') || '';
  const signature = headers.get('x-gt-signature') || '';
  if (!signature) return refuse(403, 'signature_required', 'signature required');
  const fresh = checkFreshness(timestamp, nonce, now);
  if (!fresh.ok) return refuse(403, fresh.reason, 'signature rejected');
  const valid = verifySignature({ publicKey: device.publicKey, signature, method, path, timestamp, nonce, rawBody });
  if (!valid) return refuse(403, 'bad_signature', 'signature rejected');
  try {
    if (!(await store.claimNonce(sql, device.id, nonce, now))) return refuse(403, 'replayed_nonce', 'signature rejected');
  } catch {
    return refuse(503, 'store_unavailable', 'store unavailable');
  }
  return { ok: true, device };
}

module.exports = { authenticate, bearerOf };
