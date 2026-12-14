'use strict';
/**
 * GT-S.28: signed DSSE pack licences entitle their pack(s); forged, tampered,
 * replayed, unknown-pack, or wrong-key licences stay NOT CHECKED with honest
 * reasons, preserving hosted isolation and No-Slop three-state honesty.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { issuePackLicence, verifyPackLicence, PACK_LICENCE_PREDICATE_TYPE } = require('../src/core/pack-licence');
const { signDsseStatement, sha256Hex } = require('../src/core/dsse-envelope');
const { resolveEntitlements, NOT_CHECKED_NO_KEY } = require('../src/core/licensed-modules');
const { entitlementForPackId, LICENCE_ENV_VAR, resolvePackLicence } = require('../src/core/paid-packs');
const { PUBLIC_KEY_ENV_VAR } = require('../src/core/license-client');
const { checkPaidGate } = require('../src/core/audit-front-door');

const pems = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { pub: publicKey.export({ type: 'spki', format: 'pem' }), priv: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
};
const envFor = (lic, pub) => ({ [LICENCE_ENV_VAR]: JSON.stringify(lic), [PUBLIC_KEY_ENV_VAR]: pub });

describe('pack licence entitlement (canonical verification & control pairs)', () => {
  it('control: entitled single licence grants only its pack and keeps No-Slop notChecked honest', async () => {
    const k = pems();
    const lic = issuePackLicence({ accountScope: 'acme', packId: 'ai-app-rescue' }, k.priv);
    const r = await resolveEntitlements({ env: envFor(lic, k.pub) });
    assert.equal(r.source, 'pack_licence');
    assert.ok(r.entitlements.has(entitlementForPackId('ai-app-rescue')));
    assert.ok(!r.entitlements.has(entitlementForPackId('polyglot-appsec')));
    assert.ok(!r.entitlements.has('no-slop'));
    assert.equal(r.notChecked, NOT_CHECKED_NO_KEY);
    assert.equal(r.keyReason, null);
  });

  it('control: no licence is NOT CHECKED with null keyReason', async () => {
    const r = await resolveEntitlements({ env: {} });
    assert.equal(r.source, 'none');
    assert.equal(r.entitlements.size, 0);
    assert.equal(r.notChecked, NOT_CHECKED_NO_KEY);
    assert.equal(r.keyReason, null);
  });

  it('supports escaped-newline single-line PEM and JSON { keyId: pem } rotation maps', async () => {
    const oldKey = pems(); const curKey = pems();
    const licOld = issuePackLicence({ accountScope: 'acme', packId: 'ai-app-rescue' }, oldKey.priv);
    const licCur = issuePackLicence({ accountScope: 'acme', packId: 'polyglot-appsec' }, curKey.priv);

    const rEscaped = await resolveEntitlements({ env: envFor(licOld, oldKey.pub.replace(/\n/g, '\\n')) });
    assert.equal(rEscaped.source, 'pack_licence');
    assert.ok(rEscaped.entitlements.has('pack:ai-app-rescue'));
    assert.equal(rEscaped.keyReason, null);

    const rotMap = JSON.stringify({ 'key-2026-01': oldKey.pub.replace(/\n/g, '\\n'), 'key-2026-02': curKey.pub });
    assert.ok((await resolveEntitlements({ env: envFor(licOld, rotMap) })).entitlements.has('pack:ai-app-rescue'));
    assert.ok((await resolveEntitlements({ env: envFor(licCur, rotMap) })).entitlements.has('pack:polyglot-appsec'));

    const rUnknown = await resolveEntitlements({ env: envFor(issuePackLicence({ accountScope: 'acme', packId: 'ai-app-rescue' }, pems().priv), rotMap) });
    assert.equal(rUnknown.entitlements.size, 0);
    assert.match(rUnknown.keyReason, /signature verification failed/i);

    const rBadJsonKey = await resolveEntitlements({ env: { [LICENCE_ENV_VAR]: JSON.stringify(licOld), [PUBLIC_KEY_ENV_VAR]: '{broken-json' } });
    assert.equal(rBadJsonKey.entitlements.size, 0);
    assert.match(rBadJsonKey.keyReason, /entitlement public key is invalid/);
  });

  it('supports a JSON array of multiple DSSE pack licences (bundles/suites offline)', async () => {
    const k = pems();
    const bundle = [
      issuePackLicence({ accountScope: 'acme', packId: 'tech-dd-license' }, k.priv),
      issuePackLicence({ accountScope: 'acme', packId: 'mergers-dataroom' }, k.priv),
    ];
    const r = await resolveEntitlements({ env: envFor(bundle, k.pub) });
    assert.equal(r.source, 'pack_licence');
    assert.ok(r.entitlements.has('pack:tech-dd-license') && r.entitlements.has('pack:mergers-dataroom'));
    assert.ok(!r.entitlements.has('pack:ai-app-rescue'));
    assert.equal(r.keyReason, null);
    assert.equal(r.notChecked, NOT_CHECKED_NO_KEY);
  });

  it('security: rejects tampered payload, tampered signature, and wrong key with honest keyReason', async () => {
    const a = pems(); const b = pems();
    const lic = issuePackLicence({ accountScope: 'acme', packId: 'ai-app-rescue' }, a.priv);

    const wrongKey = await resolveEntitlements({ env: envFor(lic, b.pub) });
    assert.equal(wrongKey.entitlements.size, 0);
    assert.ok(wrongKey.notChecked);
    assert.match(wrongKey.keyReason, /signature verification failed/i);

    const rawStmt = JSON.parse(Buffer.from(lic.payload, 'base64').toString('utf8'));
    rawStmt.predicate.packId = 'mergers-dataroom';
    const rPayload = await resolveEntitlements({ env: envFor({ ...lic, payload: Buffer.from(JSON.stringify(rawStmt)).toString('base64') }, a.pub) });
    assert.equal(rPayload.entitlements.size, 0);
    assert.ok(rPayload.notChecked);
    assert.match(rPayload.keyReason, /signature verification failed/i);

    const sigBuf = Buffer.from(lic.signatures[0].sig, 'base64');
    sigBuf[0] ^= 0x01;
    const rSig = await resolveEntitlements({ env: envFor({ ...lic, signatures: [{ ...lic.signatures[0], sig: sigBuf.toString('base64') }] }, a.pub) });
    assert.equal(rSig.entitlements.size, 0);
    assert.ok(rSig.notChecked);
    assert.match(rSig.keyReason, /signature verification failed/i);
  });

  it('security: rejects cross-predicateType DSSE replay and forged subject signed by the SAME key', async () => {
    const k = pems();
    const issuedAt = '2026-12-12T00:00:00.000Z';
    const pred = { accountScope: 'acme', packId: 'ai-app-rescue', subscriptionId: null, issuedAt };
    const goodSubj = [{ name: 'acme:ai-app-rescue', digest: { sha256: sha256Hex(`acme\nai-app-rescue\n${issuedAt}`) } }];

    const replayed = signDsseStatement(pred, k.priv, { predicateType: 'urn:gatetest:merge-attestation:v1', subjects: goodSubj });
    assert.equal(verifyPackLicence(replayed, k.pub).ok, false);
    const rReplay = await resolveEntitlements({ env: envFor(replayed, k.pub) });
    assert.equal(rReplay.entitlements.size, 0);
    assert.match(rReplay.keyReason, /Unexpected predicateType/);

    const badSubjName = signDsseStatement(pred, k.priv, { predicateType: PACK_LICENCE_PREDICATE_TYPE, subjects: [{ name: 'other:ai-app-rescue', digest: goodSubj[0].digest }] });
    const badSubjHash = signDsseStatement(pred, k.priv, { predicateType: PACK_LICENCE_PREDICATE_TYPE, subjects: [{ name: 'acme:ai-app-rescue', digest: { sha256: sha256Hex('wrong') } }] });
    const emptyScope = signDsseStatement({ ...pred, accountScope: '' }, k.priv, { predicateType: PACK_LICENCE_PREDICATE_TYPE, subjects: [{ name: ':ai-app-rescue', digest: { sha256: sha256Hex(`\nai-app-rescue\n${issuedAt}`) } }] });
    for (const bad of [badSubjName, badSubjHash, emptyScope]) {
      assert.equal(verifyPackLicence(bad, k.pub).ok, false);
      const r = await resolveEntitlements({ env: envFor(bad, k.pub) });
      assert.equal(r.entitlements.size, 0);
      assert.ok(r.keyReason);
    }
  });

  it('rejects unknown packId, missing public key, empty array, and malformed JSON with notChecked and keyReason', async () => {
    const k = pems();
    const rUnknown = await resolveEntitlements({ env: envFor(issuePackLicence({ accountScope: 'acme', packId: 'not-a-real-pack' }, k.priv), k.pub) });
    assert.equal(rUnknown.entitlements.size, 0);
    assert.equal(rUnknown.notChecked, NOT_CHECKED_NO_KEY);
    assert.match(rUnknown.keyReason, /unknown pack/i);

    const validLic = issuePackLicence({ accountScope: 'acme', packId: 'ai-app-rescue' }, k.priv);
    const rMissingKey = await resolveEntitlements({ env: { [LICENCE_ENV_VAR]: JSON.stringify(validLic) } });
    assert.equal(rMissingKey.entitlements.size, 0);
    assert.equal(rMissingKey.notChecked, NOT_CHECKED_NO_KEY);
    assert.match(rMissingKey.keyReason, /public key not configured/i);

    const rMalformed = await resolveEntitlements({ env: { [LICENCE_ENV_VAR]: '{nope', [PUBLIC_KEY_ENV_VAR]: k.pub } });
    assert.equal(rMalformed.entitlements.size, 0);
    assert.equal(rMalformed.notChecked, NOT_CHECKED_NO_KEY);
    assert.match(rMalformed.keyReason, /malformed JSON/i);

    const rEmptyArr = resolvePackLicence({ [LICENCE_ENV_VAR]: '[]', [PUBLIC_KEY_ENV_VAR]: k.pub });
    assert.equal(rEmptyArr.entitlements.size, 0);
    assert.match(rEmptyArr.reason, /non-empty array/);
  });

  it('security: hosted: true ignores GATETEST_PACK_LICENCE', async () => {
    const k = pems();
    const env = envFor(issuePackLicence({ accountScope: 'acme', packId: 'ai-app-rescue' }, k.priv), k.pub);
    const h1 = await resolveEntitlements({ hosted: { hosted: true }, env });
    assert.equal(h1.source, 'none');
    assert.equal(h1.entitlements.size, 0);
    assert.equal(h1.notChecked, NOT_CHECKED_NO_KEY);
    const h2 = await resolveEntitlements({ hosted: { hosted: true, licensedModules: [] }, env });
    assert.equal(h2.source, 'hosted');
    assert.equal(h2.entitlements.size, 0);
  });

  it('three-state honesty: rejected GATETEST_API_KEY + valid GATETEST_PACK_LICENCE preserves keyReason and notChecked', async () => {
    const k = pems();
    const env = { ...envFor(issuePackLicence({ accountScope: 'acme', packId: 'ai-app-rescue' }, k.priv), k.pub), GATETEST_API_KEY: 'gtmcp_rejected_key' };
    const r = await resolveEntitlements({ env, fetch: async () => ({ status: 401, json: async () => ({}) }) });
    assert.equal(r.source, 'pack_licence');
    assert.ok(r.entitlements.has('pack:ai-app-rescue') && !r.entitlements.has('no-slop'));
    assert.equal(r.notChecked, 'No-Slop Gate: key rejected');
    assert.equal(r.keyReason, 'key rejected');

    const merged = await resolveEntitlements({ env, fetch: async () => ({ status: 200, json: async () => ({ entitlements: ['no-slop'] }) }) });
    assert.equal(merged.source, 'key');
    assert.ok(merged.entitlements.has('no-slop') && merged.entitlements.has('pack:ai-app-rescue'));
    assert.equal(merged.notChecked, null);
  });

  it('end-to-end checkPaidGate honours valid pack licence and surfaces honest reason on invalid licence', async () => {
    const k = pems();
    const env = envFor(issuePackLicence({ accountScope: 'acme', packId: 'ai-app-rescue' }, k.priv), k.pub);
    assert.deepEqual(await checkPaidGate('ai-app-rescue', { env }), { ok: true });

    const other = await checkPaidGate('polyglot-appsec', { env });
    assert.equal(other.ok, false);
    assert.match(other.message, /^NOT CHECKED: .*pack:polyglot-appsec.*GATETEST_API_KEY or GATETEST_PACK_LICENCE/);

    const malformed = await checkPaidGate('ai-app-rescue', { env: { [LICENCE_ENV_VAR]: '{nope', [PUBLIC_KEY_ENV_VAR]: k.pub } });
    assert.equal(malformed.ok, false);
    assert.match(malformed.message, /malformed JSON/);

    const rejected = await checkPaidGate('polyglot-appsec', { env: { ...env, GATETEST_API_KEY: 'gtmcp_rejected' }, fetch: async () => ({ status: 401, json: async () => ({}) }) });
    assert.equal(rejected.ok, false);
    assert.match(rejected.message, /key rejected/);
  });
});
