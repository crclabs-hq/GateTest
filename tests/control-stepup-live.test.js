'use strict';
/**
 * Step-up is live: the REAL authz (session cookie, same-origin, role) sits
 * behind the step-up routes and the action route, over the real step-up
 * modules and an in-memory store. A protected action (session.revoke) is
 *   refused with no grant, allowed after challenge + verify, refused again on
 *   replay, refused after a wrong code and refused after the grant expires.
 * Nothing about authz is mocked except the database handle it is given.
 */
const { describe, it, beforeEach, afterEach, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { loadControl, makeFakeSql, KEY } = require('./control-harness');
const { fakeStepupDb } = require('./helpers/control-stepup-db');

const SAVED = { k: process.env.GATETEST_SECRETS_MASTER_KEY, a: process.env.CONTROL_AUDIT_KEY };
process.env.GATETEST_SECRETS_MASTER_KEY = crypto.randomBytes(32).toString('hex');
process.env.CONTROL_AUDIT_KEY = KEY;
after(() => {
  for (const [n, v] of [['GATETEST_SECRETS_MASTER_KEY', SAVED.k], ['CONTROL_AUDIT_KEY', SAVED.a]]) { if (v === undefined) delete process.env[n]; else process.env[n] = v; }
});

const NOW = Date.parse('2026-11-01T00:00:00Z');
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32decode(text) {
  let bits = 0, value = 0; const out = [];
  for (const ch of text) { value = (value << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
function hotp(secret, step) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac('sha1', secret).update(msg).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1000000).padStart(6, '0');
}

/** A real Response (step-up routes) or the harness's NextResponse double (authz refusals). */
const bodyOf = async (res) => (typeof res.json === 'function' ? res.json() : res.body);

async function world() {
  const fake = makeFakeSql();
  const sdb = fakeStepupDb();
  const sessions = loadControl('app/lib/control/session.ts');
  const realAuthz = loadControl('app/lib/control/authz.ts');
  const authz = { ...realAuthz, requireActor: (req, opts) => realAuthz.requireActor(req, opts, { sql: fake.sql }) };
  // passkeys are not under test here (control-stepup-passkey.test.js); TOTP is the factor.
  const ov = { 'control/authz.ts': authz, 'stepup/db.ts': sdb.module, 'stepup/passkey.ts': { hasPasskey: async () => false } };
  const bind = { ua: 'UA-1', ip: '203.0.113.7', now: new Date() };
  const op = (await sessions.createSession(fake.sql, { login: 'Craig', role: 'owner' }, bind)).data;
  const victim = (await sessions.createSession(fake.sql, { login: 'eve', role: 'viewer' }, bind)).data;
  const { stableStringify, sha256Hex } = loadControl('app/lib/control/contracts.ts');
  const stepup = (name) => loadControl(`app/api/control/stepup/${name}/route.ts`, ov).POST;
  const actionRoute = loadControl('app/api/control/actions/[name]/route.ts', ov).POST;
  const req = (body, token = op.token, headers = {}) => new Request('https://x.test/api', {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'user-agent': 'UA-1', 'x-forwarded-for': '203.0.113.7', 'sec-fetch-site': 'same-origin', cookie: `gt_console=${token}`, ...headers },
  });
  const input = { sessionId: victim.id };
  const inputSha256 = sha256Hex(stableStringify(input));
  const revoke = async (r = req({ input })) => {
    const res = await actionRoute(r, { params: Promise.resolve({ name: 'session.revoke' }) });
    return { status: res.status, body: await bodyOf(res) };
  };
  const call = async (name, body, r) => { const res = await stepup(name)(r || req(body)); return { status: res.status, body: await bodyOf(res) }; };
  async function factor() {
    const e = await call('totp/enroll', {});
    assert.equal(e.status, 200);
    const secret = b32decode(e.body.secret);
    const code = (dstep = 0) => hotp(secret, Math.floor(Date.now() / 30000) + dstep);
    assert.equal((await call('totp/verify', { code: code() })).status, 200); // confirm the enrollment
    sdb.totp.get('craig').last_step -= 1; // model "next window"
    return code;
  }
  return { fake, sdb, op, victim, req, revoke, call, factor, input, inputSha256 };
}

describe('step-up is live behind the real authz', () => {
  let w;
  beforeEach(async () => { mock.timers.enable({ apis: ['Date'], now: NOW }); w = await world(); });
  afterEach(() => mock.timers.reset());

  it('no grant: the protected action is refused 403 step_up_required and the victim session stays live', async () => {
    const r = await w.revoke();
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'step_up_required');
    assert.equal(w.fake.db.sessions.get(w.victim.id).revoked_at, null);
  });

  it('challenge, verify, then allowed: the grant is bound to this action and input, and single use', async () => {
    const code = await w.factor();
    const g = await w.call('totp/verify', { code: code(), action: 'session.revoke', inputSha256: w.inputSha256 });
    assert.equal(g.status, 200);
    assert.equal(g.body.grantExpiresInSeconds, 300);
    const ok = await w.revoke();
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.notEqual(w.fake.db.sessions.get(w.victim.id).revoked_at, null);
    const replay = await w.revoke();
    assert.equal(replay.status, 403);
    assert.equal(replay.body.reason, 'already_used');
  });

  it('a wrong code is 401, mints nothing, and the action stays refused', async () => {
    await w.factor();
    const bad = await w.call('totp/verify', { code: '000000', action: 'session.revoke', inputSha256: w.inputSha256 });
    assert.equal(bad.status, 401);
    assert.equal(w.sdb.grants.length, 0);
    assert.equal((await w.revoke()).status, 403);
  });

  it('a grant for another input does not unlock this one', async () => {
    const code = await w.factor();
    const other = crypto.createHash('sha256').update('other').digest('hex');
    assert.equal((await w.call('totp/verify', { code: code(), action: 'session.revoke', inputSha256: other })).status, 200);
    assert.equal((await w.revoke()).status, 403);
  });

  it('an expired grant is refused (control: the same grant, a minute earlier, works)', async () => {
    const code = await w.factor();
    await w.call('totp/verify', { code: code(), action: 'session.revoke', inputSha256: w.inputSha256 });
    w.sdb.now += 301 * 1000;
    const late = await w.revoke();
    assert.equal(late.status, 403);
    assert.equal(late.body.reason, 'expired');
    w.sdb.now -= 301 * 1000;
    w.sdb.now += 60 * 1000;
    assert.equal((await w.revoke()).status, 200);
  });

  it('the real authz still guards the step-up routes: no cookie 401, cross-site 403, viewer role 403', async () => {
    const anon = await w.call('totp/enroll', {}, new Request('https://x.test/api', { method: 'POST', body: '{}', headers: { 'sec-fetch-site': 'same-origin' } }));
    assert.equal(anon.status, 401);
    const cross = await w.call('totp/enroll', {}, w.req({}, w.op.token, { 'sec-fetch-site': 'cross-site' }));
    assert.equal(cross.status, 403);
    assert.equal(cross.body.error, 'cross_origin');
    const viewer = await w.call('totp/enroll', {}, w.req({}, w.victim.token));
    assert.equal(viewer.status, 403);
    assert.equal((await w.call('totp/enroll', {})).status, 200); // control: the operator passes
  });
});
