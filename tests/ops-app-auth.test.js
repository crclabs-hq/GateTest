'use strict';

/**
 * GateTest Ops app: pairing, device tokens and signed actions.
 * Control pairs: every refusal has the accepted case beside it.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { NOW, createFakeSql, makePhone, pairPhone, headersOf, bearer, store } = require('./ops-app-helpers');
const { pairDevice } = require('../website/app/lib/ops-app/pairing');
const { authenticate } = require('../website/app/lib/ops-app/auth');
const sig = require('../website/app/lib/ops-app/signature');
const api = require('../website/app/lib/ops-app/app-api');
const { PAIRING_CODE_ALPHABET, PAIRING_CODE_TTL_MS, MAX_SKEW_SECONDS, PAIR_MAX_FAILURES } = require('../website/app/lib/ops-app/config');

const later = (ms) => new Date(NOW.getTime() + ms);

describe('pairing codes', () => {
  it('mints 8 unambiguous characters, stores only a hash, expires in ten minutes', async () => {
    const sql = createFakeSql();
    const { code, expiresAt } = await store.createPairingCode(sql, { createdBy: 'me', now: NOW });
    assert.equal(code.length, 8);
    assert.ok([...code].every((c) => PAIRING_CODE_ALPHABET.includes(c)));
    assert.equal(Date.parse(expiresAt) - NOW.getTime(), PAIRING_CODE_TTL_MS);
    assert.equal(PAIRING_CODE_TTL_MS, 600000);
    const stored = JSON.stringify([...sql.db.codes.entries()]);
    assert.ok(!stored.includes(code), 'the plaintext code is never stored');
    assert.ok(sql.db.codes.has(store.sha256Hex(code)));
  });

  it('a fresh code pairs, and returns a token and device id', async () => {
    const sql = createFakeSql();
    const { code } = await store.createPairingCode(sql, { createdBy: 'me', now: NOW });
    const phone = makePhone();
    const res = await pairDevice({ sql, body: { code: code.toLowerCase(), devicePublicKey: phone.publicKey, deviceName: 'Craig iPhone' }, now: NOW });
    assert.equal(res.status, 200);
    assert.ok(res.body.deviceToken.length >= 40 && res.body.deviceId);
    assert.deepEqual(Object.keys(res.body).sort(), ['deviceId', 'deviceToken']);
  });

  it('a code is single use: the second pairing is refused with 401', async () => {
    const sql = createFakeSql();
    const { code } = await store.createPairingCode(sql, { createdBy: 'me', now: NOW });
    const body = { code, devicePublicKey: makePhone().publicKey, deviceName: 'a' };
    assert.equal((await pairDevice({ sql, body, now: NOW })).status, 200);
    const again = await pairDevice({ sql, body: { ...body, devicePublicKey: makePhone().publicKey }, now: NOW });
    assert.equal(again.status, 401);
    assert.equal(again.body.code, 'bad_code');
    assert.equal(sql.db.devices.size, 1);
  });

  it('an expired code is refused (control: the same code a minute earlier works)', async () => {
    const sql = createFakeSql();
    const { code } = await store.createPairingCode(sql, { createdBy: 'me', now: NOW });
    const body = { code, devicePublicKey: makePhone().publicKey };
    assert.equal((await pairDevice({ sql, body, now: later(PAIRING_CODE_TTL_MS + 1000) })).status, 401);
    assert.equal((await pairDevice({ sql, body, now: later(PAIRING_CODE_TTL_MS - 60000) })).status, 200);
  });

  it('a wrong code is refused and audited', async () => {
    const sql = createFakeSql();
    const res = await pairDevice({ sql, body: { code: 'AAAAAAAA', devicePublicKey: makePhone().publicKey }, now: NOW });
    assert.equal(res.status, 401);
    assert.equal(sql.db.audit.filter((a) => a.action === 'pair' && a.outcome === 'bad_code').length, 1);
  });

  it('a malformed public key is refused BEFORE the code is spent', async () => {
    const sql = createFakeSql();
    const { code } = await store.createPairingCode(sql, { createdBy: 'me', now: NOW });
    const bad = await pairDevice({ sql, body: { code, devicePublicKey: 'bm90IGEga2V5' }, now: NOW });
    assert.equal(bad.status, 400);
    assert.equal((await pairDevice({ sql, body: { code, devicePublicKey: makePhone().publicKey }, now: NOW })).status, 200);
  });

  it('only P-256 keys are accepted (an RSA SPKI is refused)', () => {
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    assert.equal(store.normalisePublicKey(rsa), null);
    assert.ok(store.normalisePublicKey(makePhone().publicKey));
  });

  it('guessing is throttled: after the failure budget even a good code is refused with 429', async () => {
    const sql = createFakeSql();
    const key = makePhone().publicKey;
    for (let i = 0; i < PAIR_MAX_FAILURES; i++) await pairDevice({ sql, body: { code: 'ZZZZZZZZ', devicePublicKey: key }, now: NOW });
    const { code } = await store.createPairingCode(sql, { createdBy: 'me', now: NOW });
    const res = await pairDevice({ sql, body: { code, devicePublicKey: key }, now: NOW });
    assert.equal(res.status, 429);
  });

  it('the database being down is a 503, never a pairing', async () => {
    const sql = createFakeSql();
    sql.failNext();
    const res = await pairDevice({ sql, body: { code: 'AAAAAAAA', devicePublicKey: makePhone().publicKey }, now: NOW });
    assert.equal(res.status, 503);
  });
});

describe('device tokens', () => {
  it('unpaired: no token, a wrong token and garbage all answer 401', async () => {
    const sql = createFakeSql();
    await pairPhone(sql);
    for (const headers of [{}, bearer('x'.repeat(43)), { authorization: 'Basic abc' }, bearer('')]) {
      const res = await api.overview({ sql, headers: headersOf(headers), method: 'GET', path: '/api/admin/app/overview', rawBody: '', now: NOW, deps: {} });
      assert.equal(res.status, 401, JSON.stringify(headers));
      assert.deepEqual(res.body, { error: 'unauthorized', code: 'unauthorized' });
    }
  });

  it('the token is stored hashed and a paired token authenticates (control)', async () => {
    const sql = createFakeSql();
    const { deviceToken, deviceId } = await pairPhone(sql);
    assert.ok(!JSON.stringify([...sql.db.devices.values()]).includes(deviceToken), 'no plaintext token at rest');
    const who = await authenticate({ sql, headers: headersOf(bearer(deviceToken)), method: 'GET', path: '/x', now: NOW });
    assert.equal(who.ok, true);
    assert.equal(who.device.id, deviceId);
  });

  it('a revoked device is 401 at once; revoke is idempotent', async () => {
    const sql = createFakeSql();
    const { deviceToken, deviceId } = await pairPhone(sql);
    assert.equal(await store.revokeDevice(sql, deviceId, NOW), true);
    assert.equal(await store.revokeDevice(sql, deviceId, NOW), false);
    const who = await authenticate({ sql, headers: headersOf(bearer(deviceToken)), method: 'GET', path: '/x', now: NOW });
    assert.equal(who.status, 401);
  });

  it('an expired token is 401', async () => {
    const sql = createFakeSql();
    const { deviceToken } = await pairPhone(sql);
    const who = await authenticate({ sql, headers: headersOf(bearer(deviceToken)), method: 'GET', path: '/x', now: later(366 * 86400000) });
    assert.equal(who.status, 401);
  });

  it('the device list never carries a token, a hash or a key', async () => {
    const sql = createFakeSql();
    const { deviceToken, phone } = await pairPhone(sql);
    const text = JSON.stringify(await store.listDevices(sql));
    assert.ok(!text.includes(deviceToken) && !text.includes(phone.publicKey) && !/token_hash|public_key|publicKey/.test(text));
  });
});

describe('signed actions', () => {
  const path = '/api/admin/app/merges/12/merge';
  const body = JSON.stringify({ head: 'a'.repeat(40) });
  async function setup() {
    const sql = createFakeSql();
    const paired = await pairPhone(sql);
    const call = (headers, over = {}) => authenticate({ sql, headers: headersOf({ ...bearer(paired.deviceToken), ...headers }), method: 'POST', path, rawBody: body, signed: true, now: NOW, ...over });
    return { sql, paired, call };
  }

  it('a valid signature passes', async () => {
    const { paired, call } = await setup();
    assert.equal((await call(paired.phone.sign({ method: 'POST', path, rawBody: body }))).ok, true);
  });

  it('no signature headers at all: 403 signature_required', async () => {
    const { call } = await setup();
    const res = await call({});
    assert.equal(res.status, 403);
    assert.equal(res.code, 'signature_required');
  });

  it('a signature from another key is 403 bad_signature (a stolen token alone cannot act)', async () => {
    const { call } = await setup();
    const thief = makePhone();
    const res = await call(thief.sign({ method: 'POST', path, rawBody: body }));
    assert.equal(res.status, 403);
    assert.equal(res.code, 'bad_signature');
  });

  it('a signature over a different body, path or method is refused (every field is bound)', async () => {
    const { paired, call } = await setup();
    assert.equal((await call(paired.phone.sign({ method: 'POST', path, rawBody: '{"head":"b"}' }))).code, 'bad_signature');
    assert.equal((await call(paired.phone.sign({ method: 'POST', path: '/api/admin/app/merges/13/merge', rawBody: body }))).code, 'bad_signature');
    assert.equal((await call(paired.phone.sign({ method: 'PUT', path, rawBody: body }))).code, 'bad_signature');
  });

  it('clock skew over 300s is refused in both directions; at the edge it passes', async () => {
    const { paired, call } = await setup();
    const at = (s) => paired.phone.sign({ method: 'POST', path, rawBody: body, timestamp: Math.floor(NOW.getTime() / 1000) + s });
    assert.equal((await call(at(MAX_SKEW_SECONDS + 1))).code, 'clock_skew');
    assert.equal((await call(at(-(MAX_SKEW_SECONDS + 1)))).code, 'clock_skew');
    assert.equal((await call(at(MAX_SKEW_SECONDS - 1))).ok, true);
  });

  it('a replayed nonce is refused, and the replay is persisted in the database', async () => {
    const { sql, paired, call } = await setup();
    const headers = paired.phone.sign({ method: 'POST', path, rawBody: body });
    assert.equal((await call(headers)).ok, true);
    const replay = await call(headers);
    assert.equal(replay.status, 403);
    assert.equal(replay.code, 'replayed_nonce');
    assert.equal(sql.db.nonces.size, 1);
  });

  it('a failed signature does not burn the nonce (a stranger cannot pre-empt the real call)', async () => {
    const { sql, paired, call } = await setup();
    const real = paired.phone.sign({ method: 'POST', path, rawBody: body });
    await call({ ...makePhone().sign({ method: 'POST', path, rawBody: body, nonce: real['x-gt-nonce'] }) });
    assert.equal(sql.db.nonces.size, 0);
    assert.equal((await call(real)).ok, true);
  });

  it('a malformed nonce or timestamp is refused', async () => {
    const { paired, call } = await setup();
    assert.equal((await call(paired.phone.sign({ method: 'POST', path, rawBody: body, nonce: 'short' }))).status, 403);
    assert.equal((await call(paired.phone.sign({ method: 'POST', path, rawBody: body, timestamp: 'abc' }))).status, 403);
  });

  it('the canonical string is METHOD\\nPATH\\nTIMESTAMP\\nNONCE\\nhex(sha256(body))', () => {
    const s = sig.canonicalString({ method: 'post', path: '/p', timestamp: '1', nonce: 'n', rawBody: 'abc' });
    assert.equal(s, `POST\n/p\n1\nn\n${crypto.createHash('sha256').update('abc').digest('hex')}`);
  });
});
