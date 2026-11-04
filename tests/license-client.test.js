'use strict';
/**
 * license-client (ADR-011): the verifier call and its three states. Every
 * answer that is not a clear yes or a clear 401/403 is NOT CHECKED.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { verify, maskKey, VERIFY_PATH } = require('../src/core/license-client');

const KEY = 'gtmcp_abcdefghijklmnopqrstuvwxyz0123456789';
const answer = (status, body) => async () => ({ status, json: async () => { if (body instanceof Error) throw body; return body; } });

describe('license-client verify', () => {
  it('200 with entitlements is ok, and the call is a POST with a bearer header', async () => {
    let seen = null;
    const fetch = async (url, init) => { seen = { url, init }; return { status: 200, json: async () => ({ entitlements: ['no-slop'], org: 'acme', expiresAt: '2027-01-01' }) }; };
    const r = await verify(KEY, { fetch, baseUrl: 'https://x.test' });
    assert.deepStrictEqual(r, { ok: true, entitlements: ['no-slop'], org: 'acme', expiresAt: '2027-01-01' });
    assert.strictEqual(seen.url, `https://x.test${VERIFY_PATH}`);
    assert.strictEqual(seen.init.method, 'POST');
    assert.strictEqual(seen.init.headers.Authorization, `Bearer ${KEY}`);
    assert.strictEqual(seen.init.body, '{}');
  });

  it('401 and 403 are "key rejected"', async () => {
    for (const status of [401, 403]) {
      assert.deepStrictEqual(await verify(KEY, { fetch: answer(status, {}) }), { ok: false, reason: 'key rejected' });
    }
  });

  it('control: a 500, an unreadable body and a network error are NOT CHECKED, never ok', async () => {
    const cases = [
      answer(500, {}),
      answer(200, new SyntaxError('bad json')),
      answer(200, { nope: true }),
      async () => { throw new Error('ECONNREFUSED'); },
    ];
    for (const fetch of cases) {
      const r = await verify(KEY, { fetch });
      assert.strictEqual(r.ok, false);
      assert.match(r.reason, /^not checked: /);
    }
  });

  it('a verifier that never answers times out as not checked', async () => {
    const fetch = (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
    });
    const r = await verify(KEY, { fetch, timeoutMs: 20 });
    assert.deepStrictEqual(r, { ok: false, reason: 'not checked: the licence service did not answer in 20ms' });
  });

  it('an empty key is not checked and makes no call', async () => {
    let called = false;
    const r = await verify('  ', { fetch: async () => { called = true; return {}; } });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(called, false);
  });

  it('no message ever carries the key: it is masked to gt… and the last four', async () => {
    assert.strictEqual(maskKey(KEY), `gt…${KEY.slice(-4)}`);
    assert.strictEqual(maskKey('short'), 'gt…');
    const r = await verify(KEY, { fetch: answer(502, {}) });
    assert.ok(!r.reason.includes(KEY));
    assert.ok(r.reason.includes(`gt…${KEY.slice(-4)}`));
  });
});
