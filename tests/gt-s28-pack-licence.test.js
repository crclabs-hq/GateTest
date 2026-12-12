'use strict';
/**
 * GT-S.28: a purchased pack licence (the signed DSSE the fulfilment webhook
 * stores) entitles exactly its pack; no / forged / wrong-key licence is NOT CHECKED.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { issuePackLicence } = require('../src/core/pack-licence');
const { resolveEntitlements } = require('../src/core/licensed-modules');
const { entitlementForPackId, LICENCE_ENV_VAR } = require('../src/core/paid-packs');

const pems = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { pub: publicKey.export({ type: 'spki', format: 'pem' }), priv: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
};
const envFor = (lic, pub) => ({ [LICENCE_ENV_VAR]: JSON.stringify(lic), GATETEST_ENTITLEMENT_PUBLIC_KEY: pub });

describe('pack licence entitlement', () => {
  it('control: entitled licence grants its pack and only that pack', async () => {
    const k = pems();
    const lic = issuePackLicence({ accountScope: 'acme', packId: 'ai-app-rescue' }, k.priv);
    const r = await resolveEntitlements({ env: envFor(lic, k.pub) });
    assert.equal(r.source, 'pack_licence');
    assert.ok(r.entitlements.has(entitlementForPackId('ai-app-rescue')));
    assert.ok(!r.entitlements.has(entitlementForPackId('polyglot-appsec')));
  });
  it('control: no licence is NOT CHECKED with a reason', async () => {
    const r = await resolveEntitlements({ env: {} });
    assert.equal(r.entitlements.size, 0);
    assert.ok(r.notChecked);
  });
  it('a licence signed by another key is NOT CHECKED', async () => {
    const a = pems(); const b = pems();
    const r = await resolveEntitlements({ env: envFor(issuePackLicence({ accountScope: 'acme', packId: 'ai-app-rescue' }, a.priv), b.pub) });
    assert.equal(r.entitlements.size, 0);
    assert.ok(r.notChecked);
  });
  it('malformed licence JSON is NOT CHECKED, not a throw', async () => {
    const r = await resolveEntitlements({ env: { [LICENCE_ENV_VAR]: '{nope', GATETEST_ENTITLEMENT_PUBLIC_KEY: pems().pub } });
    assert.equal(r.entitlements.size, 0);
  });
});
