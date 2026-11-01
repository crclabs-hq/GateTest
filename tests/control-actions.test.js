'use strict';

/** ADR-008 executor: authz -> validate -> step-up -> load -> apply -> audit+event in one batch. */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadControl, makeFakeSql, makeReq, SAME, KEY } = require('./control-harness');

const actions = loadControl('app/lib/control/actions.ts');
const sessions = loadControl('app/lib/control/session.ts');
const audit = loadControl('app/lib/control/audit.ts');
const route = loadControl('app/api/control/actions/[name]/route.ts');

const env = { CONTROL_AUDIT_KEY: KEY };
const T0 = new Date('2026-10-31T10:00:00Z');
const bind = { ua: 'UA-1', ip: '203.0.113.7', now: T0 };
const actor = (role) => ({ login: 'craig', role, sessionId: 's'.repeat(64), ip: bind.ip, ua: bind.ua });
const grantOk = async () => ({ ok: true });

async function world() {
  const fake = makeFakeSql();
  const victim = await sessions.createSession(fake.sql, { login: 'eve', role: 'viewer' }, bind);
  return { ...fake, victim: victim.data };
}
const run = (w, role, input, extra = {}) =>
  actions.executeAction('session.revoke', input, actor(role), { sql: w.sql, now: T0, env, consumeStepUpGrant: grantOk, ...extra });

describe('executeAction: session.revoke end to end', () => {
  it('an operator revokes a session: effect, audit row and event land together', async () => {
    const w = await world();
    const r = await run(w, 'operator', { sessionId: w.victim.id });
    assert.equal(r.ok, true);
    assert.ok(w.db.sessions.get(w.victim.id).revoked_at, 'session is revoked');
    assert.equal(w.db.audit.length, 1);
    assert.equal(w.db.audit[0].action, 'session.revoke');
    assert.equal(w.db.audit[0].actor, 'craig');
    assert.equal(w.db.audit[0].before_state.login, 'eve');
    assert.equal(w.db.audit[0].after_state.revoked, true);
    assert.equal(w.db.events.length, 1);
    assert.equal(w.db.events[0].kind, 'action.session.revoke');
    assert.equal((await audit.verify(w.sql, {}, env)).data.checked, 1);
  });

  it('an owner may too; a viewer is refused and nothing changes', async () => {
    const w = await world();
    const denied = await run(w, 'viewer', { sessionId: w.victim.id });
    assert.deepEqual([denied.ok, denied.status, denied.error], [false, 403, 'forbidden']);
    assert.equal(w.db.sessions.get(w.victim.id).revoked_at, null);
    assert.equal(w.db.audit.length, 0);
    assert.equal((await run(w, 'owner', { sessionId: w.victim.id })).ok, true);
  });

  it('AUDIT WRITE FAILS: the effect is not applied (control: same call without the fault applies)', async () => {
    const w = await world();
    w.flags.failAuditInsert = true;
    const r = await run(w, 'operator', { sessionId: w.victim.id });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'audit_failed');
    assert.equal(w.db.sessions.get(w.victim.id).revoked_at, null, 'no audit, no effect');
    assert.equal(w.db.events.length, 0);
    w.flags.failAuditInsert = false;
    assert.equal((await run(w, 'operator', { sessionId: w.victim.id })).ok, true);
    assert.ok(w.db.sessions.get(w.victim.id).revoked_at);
  });

  it('a transaction that cannot commit changes nothing', async () => {
    const w = await world();
    w.flags.failTransaction = true;
    const r = await run(w, 'operator', { sessionId: w.victim.id });
    assert.equal(r.ok, false);
    assert.equal(w.db.sessions.get(w.victim.id).revoked_at, null);
  });

  it('a missing CONTROL_AUDIT_KEY refuses the action: not_checked, no effect', async () => {
    const w = await world();
    const r = await run(w, 'operator', { sessionId: w.victim.id }, { env: {} });
    assert.deepEqual([r.ok, r.status, r.error], [false, 503, 'not_checked']);
    assert.match(r.reason, /CONTROL_AUDIT_KEY/);
    assert.equal(w.db.sessions.get(w.victim.id).revoked_at, null);
  });

  it('step-up: refused without a grant, consumed with the bound (session, action, input hash); default fails closed', async () => {
    const w = await world();
    const seen = [];
    const denied = await run(w, 'operator', { sessionId: w.victim.id }, { consumeStepUpGrant: async () => ({ ok: false, reason: 'replayed' }) });
    assert.deepEqual([denied.status, denied.error, denied.reason], [403, 'step_up_required', 'replayed']);
    assert.equal(w.db.sessions.get(w.victim.id).revoked_at, null);
    const unwired = await run(w, 'operator', { sessionId: w.victim.id }, { consumeStepUpGrant: undefined });
    assert.equal(unwired.error, 'step_up_required');
    const done = await run(w, 'operator', { sessionId: w.victim.id }, { consumeStepUpGrant: async (...a) => { seen.push(a); return { ok: true }; } });
    assert.equal(done.ok, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0][0], 's'.repeat(64));
    assert.equal(seen[0][1], 'session.revoke');
    assert.match(seen[0][2], /^[0-9a-f]{64}$/);
  });

  it('bad input, unknown action, unknown or already revoked session are refused with the right status', async () => {
    const w = await world();
    assert.equal((await run(w, 'operator', { sessionId: 'nope' })).status, 400);
    assert.equal((await run(w, 'operator', undefined)).status, 400);
    assert.equal((await run(w, 'operator', { sessionId: 'a'.repeat(64) })).status, 404);
    const unknown = await actions.executeAction('nope.nothing', {}, actor('owner'), { sql: w.sql, env });
    assert.equal(unknown.status, 404);
    assert.equal((await run(w, 'operator', { sessionId: w.victim.id })).ok, true);
    assert.equal((await run(w, 'operator', { sessionId: w.victim.id })).status, 404);
    assert.equal(w.db.audit.length, 1, 'the refused repeat wrote nothing');
  });

  it('a store outage while loading is 503 not_checked, not a zero', async () => {
    const w = await world();
    w.flags.down = true;
    const r = await run(w, 'operator', { sessionId: w.victim.id });
    assert.deepEqual([r.ok, r.status], [false, 503]);
  });

  it('two writers racing for one chain position: one wins, the other retries onto the next', async () => {
    const w = await world();
    const other = await sessions.createSession(w.sql, { login: 'bob', role: 'viewer' }, bind);
    const [a, b] = await Promise.all([
      run(w, 'operator', { sessionId: w.victim.id }),
      run(w, 'operator', { sessionId: other.data.id }),
    ]);
    assert.equal(a.ok && b.ok, true);
    assert.deepEqual(w.db.audit.map((r) => r.seq), [1, 2]);
    assert.equal((await audit.verify(w.sql, {}, env)).data.broken, undefined);
  });
});

describe('POST /api/control/actions/<name>: the route', () => {
  const call = (w, req, name = 'session.revoke') => route.POST(req, { params: Promise.resolve({ name }) });

  it('unknown action is 404 before any session work', async () => {
    const res = await call(null, makeReq({ method: 'POST' }), 'nope');
    assert.equal(res.status, 404);
  });

  it('cross-origin and unauthenticated writes are refused before the executor runs', async () => {
    const res = await call(null, makeReq({ method: 'POST', body: { input: {} } }));
    assert.equal(res.status, 403);
    assert.equal(res.body.error, 'cross_origin');
    const anon = await call(null, makeReq({ method: 'POST', headers: SAME, body: { input: {} } }));
    assert.ok([401, 503].includes(anon.status));
  });
});
