'use strict';

/**
 * ADR-008 requireActor + sessions. Each refusal has its positive control: the
 * same request, minus the one defect, is allowed.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadControl, makeFakeSql, makeReq, SAME } = require('./control-harness');

const authz = loadControl('app/lib/control/authz.ts');
const sessions = loadControl('app/lib/control/session.ts');
const roles = loadControl('app/lib/control/roles.ts');

const T0 = new Date('2026-10-31T10:00:00Z');
const at = (ms) => new Date(T0.getTime() + ms);
const bind = { ua: 'UA-1', ip: '203.0.113.7', now: T0 };

async function open(role) {
  const fake = makeFakeSql();
  const made = await sessions.createSession(fake.sql, { login: 'Craig', role }, bind);
  return { ...fake, token: made.data.token, id: made.data.id };
}

describe('requireActor: role', () => {
  it('a viewer is refused an operator action (control: an operator passes)', async () => {
    const v = await open('viewer');
    const refused = await authz.requireActor(makeReq({ method: 'POST', headers: SAME, cookie: v.token }), { role: 'operator', mutating: true }, { sql: v.sql, now: T0 });
    assert.equal(refused.ok, false);
    assert.equal(refused.response.status, 403);
    assert.equal(refused.response.body.error, 'forbidden');
    const o = await open('operator');
    const allowed = await authz.requireActor(makeReq({ method: 'POST', headers: SAME, cookie: o.token }), { role: 'operator', mutating: true }, { sql: o.sql, now: T0 });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.actor.login, 'craig');
    assert.equal(allowed.actor.role, 'operator');
  });

  it('a viewer may read (viewer role, not mutating)', async () => {
    const v = await open('viewer');
    const r = await authz.requireActor(makeReq({ cookie: v.token }), { role: 'viewer', mutating: false }, { sql: v.sql, now: T0 });
    assert.equal(r.ok, true);
  });
});

describe('requireActor: CSRF', () => {
  it('a mutating request without same origin is refused (control: with it, allowed)', async () => {
    const o = await open('owner');
    const cross = await authz.requireActor(makeReq({ method: 'POST', cookie: o.token }), { role: 'viewer', mutating: true }, { sql: o.sql, now: T0 });
    assert.equal(cross.ok, false);
    assert.equal(cross.response.status, 403);
    assert.equal(cross.response.body.error, 'cross_origin');
    const evil = await authz.requireActor(makeReq({ method: 'POST', headers: { 'sec-fetch-site': 'cross-site' }, cookie: o.token }), { role: 'viewer', mutating: true }, { sql: o.sql, now: T0 });
    assert.equal(evil.ok, false);
    const same = await authz.requireActor(makeReq({ method: 'POST', headers: SAME, cookie: o.token }), { role: 'viewer', mutating: true }, { sql: o.sql, now: T0 });
    assert.equal(same.ok, true);
  });
});

describe('requireActor: session lifetime and binding', () => {
  const get = (o, req, now) => authz.requireActor(req, { role: 'viewer', mutating: false }, { sql: o.sql, now });

  it('no cookie, unknown token: 401', async () => {
    const o = await open('owner');
    assert.equal((await get(o, makeReq({}), T0)).response.status, 401);
    assert.equal((await get(o, makeReq({ cookie: 'nope' }), T0)).response.status, 401);
  });

  it('idle past 30 minutes is refused (control: 29 minutes is fine)', async () => {
    const o = await open('owner');
    assert.equal((await get(o, makeReq({ cookie: o.token }), at(29 * 60_000))).ok, true);
    const idle = await get(o, makeReq({ cookie: o.token }), at(29 * 60_000 + 31 * 60_000));
    assert.equal(idle.ok, false);
    assert.match(idle.response.body.reason, /idle/);
  });

  it('absolute 12 hours is refused even when active (control: 11h50 active)', async () => {
    const o = await open('owner');
    for (let m = 20; m <= 11 * 60 + 40; m += 20) assert.equal((await get(o, makeReq({ cookie: o.token }), at(m * 60_000))).ok, true, `minute ${m}`);
    const gone = await get(o, makeReq({ cookie: o.token }), at(12 * 3600_000 + 1000));
    assert.equal(gone.ok, false);
    assert.match(gone.response.body.reason, /expired/);
  });

  it('stream reconnects do NOT keep a session alive: 31 minutes of touch:false loads and it idles out', async () => {
    const o = await open('owner');
    const poll = (min) => authz.requireActor(makeReq({ cookie: o.token }), { role: 'viewer', mutating: false, touch: false }, { sql: o.sql, now: at(min * 60_000) });
    for (const m of [1, 2, 3, 10, 20, 29]) assert.equal((await poll(m)).ok, true, `minute ${m}`);
    const idle = await poll(31);
    assert.equal(idle.ok, false);
    assert.match(idle.response.body.reason, /idle/);
  });

  it('an action (touching request) within 30 minutes keeps the session alive (control for the above)', async () => {
    const o = await open('owner');
    const act = (min) => authz.requireActor(makeReq({ cookie: o.token }), { role: 'viewer', mutating: false }, { sql: o.sql, now: at(min * 60_000) });
    assert.equal((await act(20)).ok, true);
    assert.equal((await act(40)).ok, true, 'idle clock restarted at minute 20');
  });

  it('a store failure reaches the response as a stable code, never the driver text', async () => {
    const o = await open('owner');
    o.flags.down = true;
    const down = await authz.requireActor(makeReq({ cookie: o.token }), { role: 'viewer', mutating: false }, { sql: o.sql, now: T0 });
    assert.equal(down.response.body.reason, 'sessions_unavailable');
    assert.equal(JSON.stringify(down.response.body).includes('connection refused'), false);
  });

  it('a different user-agent is refused (control: same UA)', async () => {
    const o = await open('owner');
    const bad = await get(o, makeReq({ cookie: o.token, headers: { 'user-agent': 'UA-2' } }), T0);
    assert.equal(bad.ok, false);
    assert.match(bad.response.body.reason, /user-agent/);
    assert.equal((await get(o, makeReq({ cookie: o.token }), T0)).ok, true);
  });

  it('a different /24 is refused, the same /24 passes', async () => {
    const o = await open('owner');
    const other = await get(o, makeReq({ cookie: o.token, headers: { 'x-forwarded-for': '198.51.100.9' } }), T0);
    assert.equal(other.ok, false);
    assert.match(other.response.body.reason, /network/);
    const sameNet = await get(o, makeReq({ cookie: o.token, headers: { 'x-forwarded-for': '203.0.113.200' } }), T0);
    assert.equal(sameNet.ok, true);
  });

  it('a revoked session is refused; a store outage is 503 not_checked, never access', async () => {
    const o = await open('owner');
    await sessions.revokeQuery(o.sql, o.id, T0);
    assert.equal((await get(o, makeReq({ cookie: o.token }), T0)).response.status, 401);
    const o2 = await open('owner');
    o2.flags.down = true;
    const down = await get(o2, makeReq({ cookie: o2.token }), T0);
    assert.equal(down.ok, false);
    assert.equal(down.response.status, 503);
    assert.equal(down.response.body.error, 'not_checked');
    const none = await authz.requireActor(makeReq({ cookie: 'x' }), { role: 'viewer', mutating: false }, { sql: null });
    assert.equal(none.response.status, 503);
  });
});

describe('sessions: cookie, rotation, roles', () => {
  it('the cookie is always Secure, HttpOnly, SameSite=Strict; the row id is not the token', async () => {
    const o = await open('owner');
    const c = sessions.cookieHeader(o.token);
    assert.match(c, /^gt_console=/);
    for (const part of ['Secure', 'HttpOnly', 'SameSite=Strict', 'Max-Age=43200']) assert.ok(c.includes(part), part);
    assert.notEqual(o.id, o.token);
    assert.equal(o.id, sessions.sessionIdOf(o.token));
  });

  it('rotation issues a new token and the old one stops working', async () => {
    const o = await open('viewer');
    const fresh = await sessions.rotateSession(o.sql, o.id, { login: 'craig', role: 'operator' }, bind);
    assert.equal(fresh.state, 'ok');
    assert.notEqual(fresh.data.token, o.token);
    const old = await sessions.loadSession(o.sql, o.token, bind);
    assert.equal(old.state, 'empty');
    const next = await sessions.loadSession(o.sql, fresh.data.token, bind);
    assert.equal(next.data.role, 'operator');
  });

  it('the owner is seeded from GATETEST_ADMIN_USERNAMES only while no owner exists', async () => {
    const { sql, db } = makeFakeSql();
    const env = { GATETEST_ADMIN_USERNAMES: 'Craig, someone@example.com' };
    const first = await roles.resolveRole(sql, 'craig', env);
    assert.equal(first.data, 'owner');
    assert.deepEqual(db.roles.map((r) => r.login), ['craig']);
    const stranger = await roles.resolveRole(sql, 'mallory', env);
    assert.equal(stranger.state, 'empty');
    const later = await roles.resolveRole(sql, 'craig', { GATETEST_ADMIN_USERNAMES: 'eve' });
    assert.equal(later.data, 'owner');
    assert.equal(db.roles.some((r) => r.login === 'eve'), false);
  });

  it('role ranks: viewer < operator < owner', () => {
    assert.equal(roles.atLeast('owner', 'operator'), true);
    assert.equal(roles.atLeast('viewer', 'operator'), false);
    assert.equal(roles.atLeast('operator', 'operator'), true);
  });
});

describe('requireActor accepts a plain Request (the step-up shim signature)', () => {
  it('reads gt_console from the Cookie header and returns {login, role, sessionId}', async () => {
    const o = await open('operator');
    const plain = new Request('https://example.test/api/control/stepup/x', {
      method: 'POST', headers: { cookie: `a=b; gt_console=${o.token}`, 'sec-fetch-site': 'same-origin', 'user-agent': 'UA-1', 'x-forwarded-for': '203.0.113.7' },
    });
    const r = await authz.requireActor(plain, { role: 'operator', mutating: true }, { sql: o.sql, now: T0 });
    assert.equal(r.ok, true);
    assert.deepEqual([r.actor.login, r.actor.role, r.actor.sessionId], ['craig', 'operator', o.id]);
    assert.equal(authz.cookieValue('x=1; gt_console_evil=2', 'gt_console'), '');
  });
});
