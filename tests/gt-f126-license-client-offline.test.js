'use strict';
/**
 * GT-F.126 control-pair tests: Ed25519 signed offline entitlement tokens wired
 * into src/core/license-client.js and src/core/licensed-modules.js (ADR-011).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const {
  verify,
  OFFLINE_TOKEN_ENV_VAR,
  PUBLIC_KEY_ENV_VAR,
} = require('../src/core/license-client');
const { signOfflineEntitlementToken } = require('../src/core/offline-entitlement-token');
const { resolveEntitlements } = require('../src/core/licensed-modules');

function makeKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKeyObj: publicKey,
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

const ONLINE_KEY = 'gtmcp_abcdefghijklmnopqrstuvwxyz0123456789';
const BASE_NOW = Date.parse('2026-12-01T00:00:00.000Z');
const ISSUED_AT = BASE_NOW;
const EXPIRES_AT = BASE_NOW + (7 * 24 * 60 * 60 * 1000);
const GRACE_SEC = 3600;
const ACTIVE_NOW = ISSUED_AT + 60_000;
const IN_GRACE_NOW = EXPIRES_AT + 120_000;
const PAST_GRACE_NOW = EXPIRES_AT + (GRACE_SEC * 1000) + 1;

function makeClaims(overrides = {}) {
  return {
    version: 1,
    orgId: 'org_enterprise',
    tier: 'enterprise',
    features: ['no-slop', 'pack:tech-dd-license'],
    issuedAt: ISSUED_AT,
    expiresAt: EXPIRES_AT,
    gracePeriodSec: GRACE_SEC,
    keyId: 'key-2026-01',
    ...overrides,
  };
}

function tamperPayload(token) {
  const [prefix, payloadB64, sigB64] = token.split('.');
  const buf = Buffer.from(payloadB64, 'base64url');
  const idx = buf.indexOf('org_enterprise');
  assert.ok(idx > 0);
  buf[idx + 4] ^= 0x01;
  return `${prefix}.${buf.toString('base64url')}.${sigB64}`;
}

const statusFetch = (status, body = {}) => async () => ({ status, json: async () => body });

describe('GT-F.126 license-client direct offline token mode (air-gapped)', () => {
  const k1 = makeKeyPair();
  const k2 = makeKeyPair();
  const token = signOfflineEntitlementToken(makeClaims(), k1.privatePem);
  const publicKeys = { 'key-2026-01': k1.publicPem };

  it('verifies valid Ed25519 offline token with zero network calls', async () => {
    let fetchCalled = false;
    const noNet = async () => { fetchCalled = true; throw new Error('network forbidden'); };

    const viaKey = await verify(token, { fetch: noNet, publicKeys, now: ACTIVE_NOW, env: {} });
    assert.deepEqual(viaKey, {
      ok: true,
      entitlements: ['no-slop', 'pack:tech-dd-license'],
      org: 'org_enterprise',
      tier: 'enterprise',
      expiresAt: new Date(EXPIRES_AT).toISOString(),
      source: 'offline_token',
      grace: false,
    });
    assert.equal(fetchCalled, false);

    const viaOptSinglePem = await verify('', {
      fetch: noNet, offlineToken: token, publicKey: k1.publicPem, now: ACTIVE_NOW, env: {},
    });
    assert.equal(viaOptSinglePem.ok, true);
    assert.equal(viaOptSinglePem.source, 'offline_token');
    assert.equal(viaOptSinglePem.grace, false);
    assert.deepEqual(viaOptSinglePem.entitlements, ['no-slop', 'pack:tech-dd-license']);

    const viaKeyObj = await verify(null, {
      fetch: noNet, offlineToken: token, publicKey: k1.publicKeyObj, now: ACTIVE_NOW, env: {},
    });
    assert.equal(viaKeyObj.ok, true);
    assert.equal(viaKeyObj.source, 'offline_token');
    assert.equal(fetchCalled, false);
  });

  it('supports env-configured offline token and escaped-newline / JSON public keys in offline mode', async () => {
    let fetchCalled = false;
    const noNet = async () => { fetchCalled = true; throw new Error('network forbidden'); };
    const escapedPem = k1.publicPem.replace(/\n/g, '\\n');

    const resPem = await verify(ONLINE_KEY, {
      fetch: noNet,
      now: ACTIVE_NOW,
      env: {
        GATETEST_OFFLINE: '1',
        [OFFLINE_TOKEN_ENV_VAR]: token,
        [PUBLIC_KEY_ENV_VAR]: escapedPem,
      },
    });
    assert.equal(resPem.ok, true);
    assert.equal(resPem.source, 'offline_token');
    assert.equal(fetchCalled, false);

    const resJson = await verify('', {
      fetch: noNet,
      now: ACTIVE_NOW,
      env: {
        [OFFLINE_TOKEN_ENV_VAR]: token,
        [PUBLIC_KEY_ENV_VAR]: JSON.stringify({ 'key-2026-01': k1.publicPem }),
      },
    });
    assert.equal(resJson.ok, true);
    assert.equal(resJson.source, 'offline_token');
    assert.equal(fetchCalled, false);

    const offlineNoToken = await verify(ONLINE_KEY, { fetch: noNet, offline: true, env: {} });
    assert.equal(offlineNoToken.ok, false);
    assert.match(offlineNoToken.reason, /^not checked: /);
    assert.equal(fetchCalled, false);
  });

  it('handles bounded grace period honestly and blocks expired tokens past grace', async () => {
    const inGrace = await verify(token, { publicKeys, now: IN_GRACE_NOW, env: {} });
    assert.equal(inGrace.ok, true);
    assert.equal(inGrace.source, 'offline_token');
    assert.equal(inGrace.grace, true);
    assert.equal(inGrace.graceUntil, new Date(EXPIRES_AT + (GRACE_SEC * 1000)).toISOString());
    assert.equal(inGrace.graceRemainingSec, 3480);
    assert.match(inGrace.warning, /grace period/i);

    const graceDisallowed = await verify(token, { publicKeys, now: IN_GRACE_NOW, allowGrace: false, env: {} });
    assert.equal(graceDisallowed.ok, false);
    assert.match(graceDisallowed.reason, /^not checked: /);

    const expired = await verify(token, { publicKeys, now: PAST_GRACE_NOW, env: {} });
    assert.equal(expired.ok, false);
    assert.match(expired.reason, /^not checked: /);
    assert.match(expired.reason, /expired/);
  });

  it('fails closed on tampered payload, wrong key, unknown keyId, missing key, or bad key JSON', async () => {
    const tampered = tamperPayload(token);
    const badCases = [
      await verify(tampered, { publicKeys, now: ACTIVE_NOW, env: {} }),
      await verify(token, { publicKeys: { 'key-2026-01': k2.publicPem }, now: ACTIVE_NOW, env: {} }),
      await verify(token, { publicKey: k2.publicPem, now: ACTIVE_NOW, env: {} }),
      await verify(token, { publicKeys: { 'key-other': k1.publicPem }, now: ACTIVE_NOW, env: {} }),
      await verify(token, { publicKeys: {}, now: ACTIVE_NOW, env: {} }),
      await verify(token, { publicKey: null, now: ACTIVE_NOW, env: { [PUBLIC_KEY_ENV_VAR]: k1.publicPem } }),
      await verify(token, { now: ACTIVE_NOW, env: {} }),
      await verify(token, { now: ACTIVE_NOW, env: { [PUBLIC_KEY_ENV_VAR]: '{not-valid-json' } }),
    ];
    for (const r of badCases) {
      assert.equal(r.ok, false);
      assert.match(r.reason, /^not checked: /);
      assert.ok(!r.reason.includes(token), 'must never leak raw valid token');
      assert.ok(!r.reason.includes(tampered), 'must never leak raw tampered token');
    }
  });
});

describe('GT-F.126 license-client online outage fallback & 401/403 security invariant', () => {
  const k1 = makeKeyPair();
  const validToken = signOfflineEntitlementToken(makeClaims(), k1.privatePem);
  const tamperedToken = tamperPayload(validToken);
  const publicKeys = { 'key-2026-01': k1.publicPem };

  it('prefers online 200 ok when reachable, and falls back on 503, network error, and AbortError', async () => {
    const onlineOk = await verify(ONLINE_KEY, {
      fetch: statusFetch(200, { entitlements: ['no-slop'], org: 'acme', expiresAt: '2027-01-01' }),
      offlineToken: validToken,
      publicKeys,
      now: ACTIVE_NOW,
      env: {},
    });
    assert.deepEqual(onlineOk, { ok: true, entitlements: ['no-slop'], org: 'acme', expiresAt: '2027-01-01' });

    const abortFetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
    const outages = [
      statusFetch(503, {}),
      async () => { throw new Error('ECONNREFUSED'); },
      abortFetch,
    ];
    for (const fetchFn of outages) {
      const res = await verify(ONLINE_KEY, {
        fetch: fetchFn, timeoutMs: 15, offlineToken: validToken, publicKeys, now: ACTIVE_NOW, env: {},
      });
      assert.equal(res.ok, true);
      assert.equal(res.source, 'offline_token');
      assert.equal(res.grace, false);
      assert.deepEqual(res.entitlements, ['no-slop', 'pack:tech-dd-license']);
    }
  });

  it('fails closed on online outage when offline fallback token is expired, tampered, or missing key', async () => {
    const malformed = 'secret-offline-token-raw-value-do-not-leak';
    const failures = [
      await verify(ONLINE_KEY, { fetch: statusFetch(503), offlineToken: validToken, publicKeys, now: PAST_GRACE_NOW, env: {} }),
      await verify(ONLINE_KEY, { fetch: async () => { throw new Error('ECONNRESET'); }, offlineToken: tamperedToken, publicKeys, now: ACTIVE_NOW, env: {} }),
      await verify(ONLINE_KEY, { fetch: statusFetch(502), offlineToken: validToken, now: ACTIVE_NOW, env: {} }),
      await verify(ONLINE_KEY, { fetch: statusFetch(503), offlineToken: malformed, publicKeys, now: ACTIVE_NOW, env: {} }),
    ];
    for (const r of failures) {
      assert.equal(r.ok, false);
      assert.match(r.reason, /^not checked: /);
      assert.ok(!r.reason.includes(ONLINE_KEY), 'must never leak online key');
      assert.ok(!r.reason.includes(validToken), 'must never leak offline token');
      assert.ok(!r.reason.includes(tamperedToken), 'must never leak tampered token');
      assert.ok(!r.reason.includes(malformed), 'must never leak malformed token');
    }
  });

  it('CRITICAL SECURITY: online 401/403 NEVER falls back to a valid offline token', async () => {
    for (const code of [401, 403]) {
      const res = await verify(ONLINE_KEY, {
        fetch: statusFetch(code),
        offlineToken: validToken,
        publicKeys,
        now: ACTIVE_NOW,
        env: {},
      });
      assert.deepEqual(res, { ok: false, reason: 'key rejected' });
    }
  });
});

describe('GT-F.126 licensed-modules resolveEntitlements integration', () => {
  const k1 = makeKeyPair();
  const validToken = signOfflineEntitlementToken(makeClaims(), k1.privatePem);

  it('resolves offline token entitlements via env with zero network calls and preserves hosted isolation', async () => {
    let called = false;
    const noNet = async () => { called = true; throw new Error('offline'); };

    const ok = await resolveEntitlements({
      env: { [OFFLINE_TOKEN_ENV_VAR]: validToken, [PUBLIC_KEY_ENV_VAR]: k1.publicPem },
      fetch: noNet,
      now: ACTIVE_NOW,
    });
    assert.equal(ok.source, 'offline_token');
    assert.equal(ok.notChecked, null);
    assert.equal(ok.entitlements.has('no-slop'), true);
    assert.equal(called, false);

    const hostedBlocked = await resolveEntitlements({
      hosted: { hosted: true },
      env: { [OFFLINE_TOKEN_ENV_VAR]: validToken, [PUBLIC_KEY_ENV_VAR]: k1.publicPem },
      fetch: noNet,
      now: ACTIVE_NOW,
    });
    assert.equal(hostedBlocked.source, 'none');
    assert.equal(hostedBlocked.entitlements.size, 0);

    const expired = await resolveEntitlements({
      env: { [OFFLINE_TOKEN_ENV_VAR]: validToken, [PUBLIC_KEY_ENV_VAR]: k1.publicPem },
      fetch: noNet,
      now: PAST_GRACE_NOW,
    });
    assert.equal(expired.source, 'none');
    assert.equal(expired.entitlements.size, 0);
    assert.match(expired.keyReason, /^not checked: /);

    const nullEnv = await verify('', { env: null });
    assert.equal(nullEnv.ok, false);
    assert.match(nullEnv.reason, /^not checked: no key supplied/);
  });
});
