'use strict';

/**
 * GateTest Ops app — POST /pair {code, devicePublicKey, deviceName}
 *   -> {deviceToken, deviceId}
 *
 * The code was minted from the admin web UI (single use, ten minutes, stored
 * as a sha256). The public key is validated BEFORE the code is spent, so a
 * malformed request cannot burn a good code. Refused attempts are audited and
 * counted: past PAIR_MAX_FAILURES in the window the endpoint answers 429
 * without looking at the code at all.
 */

const store = require('./device-store');
const { reasonOf } = require('./util');

const refuse = (status, code, error) => ({ status, body: { error, code } });

async function pairDevice({ sql, body, now = new Date() }) {
  try {
    if (await store.pairingThrottled(sql, now)) return refuse(429, 'throttled', 'too many attempts, try again later');
    const publicKey = store.normalisePublicKey(body && body.devicePublicKey);
    if (!publicKey) return refuse(400, 'bad_public_key', 'devicePublicKey must be a base64 SPKI P-256 key');
    if (typeof (body && body.code) !== 'string' || !(await store.consumePairingCode(sql, body.code, now))) {
      await store.audit(sql, { action: 'pair', outcome: 'bad_code', now });
      return refuse(401, 'bad_code', 'invalid or expired pairing code');
    }
    const name = typeof body.deviceName === 'string' && body.deviceName.trim() ? body.deviceName.trim() : 'iPhone';
    const { deviceId, deviceToken } = await store.registerDevice(sql, { name, publicKey, now });
    await store.audit(sql, { deviceId, action: 'pair', outcome: 'ok', now });
    return { status: 200, body: { deviceToken, deviceId } };
  } catch (err) {
    return refuse(503, 'store_unavailable', `store unavailable: ${reasonOf(err)}`.slice(0, 120));
  }
}

module.exports = { pairDevice };
