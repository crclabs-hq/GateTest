'use strict';
/**
 * A software WebAuthn authenticator (ES256, attestation "none") for tests.
 * It builds the registration and assertion JSON a browser would send, so the
 * real @simplewebauthn/server verifies real signatures. `origin` and `rpId`
 * are parameters so a test can make a wrong-origin or wrong-RP authenticator.
 */

const crypto = require('node:crypto');

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest();

function cborHead(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
}

function cbor(v) {
  if (Buffer.isBuffer(v)) return Buffer.concat([cborHead(2, v.length), v]);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([cborHead(3, b.length), b]); }
  if (typeof v === 'number') return v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v);
  if (v instanceof Map) return Buffer.concat([cborHead(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error('cbor: unsupported value');
}

function newAuthenticator({ origin, rpId, counter = 0 } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
  const credId = crypto.randomBytes(32);
  const state = { counter, origin, rpId, credId, id: b64u(credId) };

  function authData(withCred, flags) {
    const head = Buffer.alloc(37);
    sha256(Buffer.from(state.rpId)).copy(head, 0);
    head[32] = flags;
    head.writeUInt32BE(state.counter, 33);
    if (!withCred) return head;
    const len = Buffer.alloc(2); len.writeUInt16BE(credId.length);
    return Buffer.concat([head, Buffer.alloc(16), len, credId, cose]);
  }
  const clientData = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin: state.origin, crossOrigin: false }));

  state.register = (challenge) => {
    const att = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData(true, 0x45 | 0x40)]]));
    return { id: state.id, rawId: state.id, type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: b64u(clientData('webauthn.create', challenge)), attestationObject: b64u(att), transports: ['internal'] } };
  };
  /** counterOverride lets a test present a regressed or repeated counter. */
  state.assert = (challenge, counterOverride) => {
    state.counter = counterOverride === undefined ? state.counter + 1 : counterOverride;
    const ad = authData(false, 0x05);
    const cd = clientData('webauthn.get', challenge);
    const sig = crypto.sign('sha256', Buffer.concat([ad, sha256(cd)]), privateKey);
    return { id: state.id, rawId: state.id, type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: b64u(cd), authenticatorData: b64u(ad), signature: b64u(sig) } };
  };
  return state;
}

module.exports = { newAuthenticator };
