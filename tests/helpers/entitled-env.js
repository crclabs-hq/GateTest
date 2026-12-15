'use strict';
/**
 * Env carrying a real Ed25519-signed offline entitlement token for one audit
 * pack: the customer path (GT-F.126), no network, no first-party grant. One
 * definition for every test that runs a paid pack through a child process.
 */
const crypto = require('node:crypto');
const { OFFLINE_TOKEN_ENV_VAR, PUBLIC_KEY_ENV_VAR } = require('../../src/core/license-client');
const { signOfflineEntitlementToken } = require('../../src/core/offline-entitlement-token');
const { entitlementForPackId } = require('../../src/core/paid-packs');

function entitledEnv(packId) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const now = Date.now();
  const token = signOfflineEntitlementToken(
    { version: 1, orgId: 'org_test', tier: 'enterprise', features: [entitlementForPackId(packId)], issuedAt: now - 3600000, expiresAt: now + 3600000, gracePeriodSec: 60, keyId: 'k1' },
    privateKey.export({ type: 'pkcs8', format: 'pem' }),
  );
  return { [OFFLINE_TOKEN_ENV_VAR]: token, [PUBLIC_KEY_ENV_VAR]: publicKey.export({ type: 'spki', format: 'pem' }) };
}

module.exports = { entitledEnv };
