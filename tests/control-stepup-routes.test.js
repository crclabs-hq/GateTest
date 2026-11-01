'use strict';
/**
 * Mission Control S0 step-up routes, end to end over the real http/index/rate/
 * totp modules and an in-memory Postgres stand-in. The auth shim is replaced
 * by a mock actor; the shim itself is also proven fail-closed.
 */

const { describe, it, beforeEach, afterEach, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { fakeStepupDb } = require('./helpers/control-stepup-db');

const SAVED_KEY = process.env.GATETEST_SECRETS_MASTER_KEY;
process.env.GATETEST_SECRETS_MASTER_KEY = crypto.randomBytes(32).toString('hex');
after(() => { if (SAVED_KEY === undefined) delete process.env.GATETEST_SECRETS_MASTER_KEY; else process.env.GATETEST_SECRETS_MASTER_KEY = SAVED_KEY; });
const D = 'app/lib/control/stepup/';
const R = 'app/api/control/stepup/';
const HASH = crypto.createHash('sha256').update('payload').digest('hex');
const NOW = Date.parse('2026-11-01T00:00:00Z');
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32decode(text) {
  let bits = 0, value = 0;
  const out = [];
  for (const ch of text) { value = (value << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
function hotp(secret, step) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac('sha1', secret).update(msg).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1000000).padStart(6, '0');
}
const ACTOR = { login: 'craig', role: 'owner', sessionId: 'sess-1' };

function world() {
  const db = fakeStepupDb();
  const m = { './db': db.module };
  const index = loadTsRoute(D + 'index.ts', m);
  const rate = loadTsRoute(D + 'rate.ts', m);
  const totp = loadTsRoute(D + 'totp.ts', m);
  const passkey = loadTsRoute(D + 'passkey.ts', { ...m, '../../site-url': { siteUrl: () => 'https://console.example.test' } });
  const state = { actor: ACTOR };
  const http = loadTsRoute(D + 'http.ts', {
    './authz-contract': { requireActor: async () => (state.actor ? { ok: true, actor: state.actor } : { ok: false, response: new Response('{}', { status: 401 }) }) },
    './index': index, './rate': rate, './passkey': passkey, './totp': totp,
  });
  const mocks = {
    '@/app/lib/control/stepup/http': http, '@/app/lib/control/stepup/totp': totp, '@/app/lib/control/stepup/passkey': passkey,
  };
  const route = (name) => loadTsRoute(R + name + '/route.ts', mocks).POST;
  return { db, index, totp, state, route };
}

const post = (body) => new Request('https://x.test/api', { method: 'POST', body: JSON.stringify(body), headers: { 'x-forwarded-for': '198.51.100.9' } });
const call = async (h, body) => { const r = await h(post(body)); return { status: r.status, body: await r.json() }; };

describe('step-up routes', () => {
  let w;
  beforeEach(() => { mock.timers.enable({ apis: ['Date'], now: NOW }); w = world(); });
  afterEach(() => { mock.timers.reset(); });

  async function enrolled() {
    const e = await call(w.route('totp/enroll'), {});
    assert.equal(e.status, 200);
    const secret = b32decode(e.body.secret);
    const code = () => hotp(secret, Math.floor(NOW / 30000));
    return { secret, code };
  }

  it('enroll, confirm (recovery codes once), then a code mints a grant that consumes exactly once', async () => {
    const { code } = await enrolled();
    const first = await call(w.route('totp/verify'), { code: code() });
    assert.equal(first.status, 200);
    assert.equal(first.body.recoveryCodes.length, 10);
    // the same step is a replay, a later step is needed: move the stored step back one to model "next window"
    w.db.totp.get('craig').last_step -= 1;
    const g = await call(w.route('totp/verify'), { code: code(), action: 'fleet.restart', inputSha256: HASH });
    assert.equal(g.status, 200);
    assert.equal(g.body.grantExpiresInSeconds, 300);
    assert.equal((await w.index.consumeStepUpGrant('sess-1', 'fleet.restart', HASH)).ok, true);
    assert.equal((await w.index.consumeStepUpGrant('sess-1', 'fleet.restart', HASH)).ok, false);
  });

  it('a wrong code is 401; the 6th attempt after five failures is locked (429) even with the right code', async () => {
    const { code } = await enrolled();
    for (let i = 0; i < 5; i++) assert.equal((await call(w.route('totp/verify'), { code: '000000', action: 'a', inputSha256: HASH })).status, 401);
    const locked = await call(w.route('totp/verify'), { code: code(), action: 'a', inputSha256: HASH });
    assert.equal(locked.status, 429);
    assert.equal(w.db.grants.length, 0);
  });

  it('DB down is 503 and mints nothing', async () => {
    await enrolled();
    w.db.fail = true;
    const r = await call(w.route('recovery/verify'), { code: 'aaaa-bbbb-cccc-dddd', action: 'a', inputSha256: HASH });
    assert.equal(r.status, 503);
    assert.equal(w.db.grants.length, 0);
  });

  it('a used recovery code is refused at the route, an unused one mints a grant', async () => {
    const { code } = await enrolled();
    const codes = (await call(w.route('totp/verify'), { code: code() })).body.recoveryCodes;
    const ok = await call(w.route('recovery/verify'), { code: codes[0], action: 'a', inputSha256: HASH });
    assert.equal(ok.status, 200);
    const again = await call(w.route('recovery/verify'), { code: codes[0], action: 'a', inputSha256: HASH });
    assert.equal(again.status, 401);
  });

  it('a missing binding is 400, bad JSON is 400, no actor is refused', async () => {
    await enrolled();
    assert.equal((await call(w.route('recovery/verify'), { code: 'x' })).status, 400);
    const bad = await w.route('recovery/verify')(new Request('https://x.test/api', { method: 'POST', body: '{nope' }));
    assert.equal(bad.status, 400);
    w.state.actor = null;
    assert.equal((await call(w.route('totp/enroll'), {})).status, 401);
  });

  it('once a factor exists, adding another needs a stepup.enroll grant (a stolen session cannot add its own)', async () => {
    const { code } = await enrolled();
    await call(w.route('totp/verify'), { code: code() });
    assert.equal((await call(w.route('passkey/register/options'), {})).status, 403);
    await w.index.issueGrant('sess-1', 'stepup.enroll', crypto.createHash('sha256').update('craig').digest('hex'));
    assert.equal((await call(w.route('passkey/register/options'), {})).status, 200);
    assert.equal((await call(w.route('passkey/register/options'), {})).status, 403); // grant was single-use
  });

  it('the authz shim fails closed until the real module is swapped in', async () => {
    const shim = loadTsRoute(D + 'authz-contract.ts', {});
    const r = await shim.requireActor(new Request('https://x.test'), { role: 'operator', mutating: true });
    assert.equal(r.ok, false);
    assert.equal(r.response.status, 503);
  });
});
