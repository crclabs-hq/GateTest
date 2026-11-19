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
    assert.match(r.blastRadius, /signs eve \(viewer\) out of 1 console session/);
    assert.equal(w.db.events[0].data.blastRadius, r.blastRadius, 'the blast radius is recorded with the event');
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

  it('an unknown action is never answered before the actor check (no 404 without a session)', async () => {
    const res = await call(null, makeReq({ method: 'POST' }), 'nope');
    assert.notEqual(res.status, 404);
  });

  it('cross-origin and unauthenticated writes are refused before the executor runs', async () => {
    const res = await call(null, makeReq({ method: 'POST', body: { input: {} } }));
    assert.equal(res.status, 403);
    assert.equal(res.body.error, 'cross_origin');
    const anon = await call(null, makeReq({ method: 'POST', headers: SAME, body: { input: {} } }));
    assert.ok([401, 503].includes(anon.status));
  });
});

describe('POST /api/control/actions/<name>: names cannot be enumerated', () => {
  const real = loadControl('app/lib/control/authz.ts');
  async function routeWith(sql) {
    const wrapped = { ...real, requireActor: (req, o) => real.requireActor(req, o, { sql, now: T0 }) };
    return loadControl('app/api/control/actions/[name]/route.ts', { 'app/lib/control/authz.ts': wrapped });
  }
  const post = (r, name, cookie) =>
    r.POST(makeReq({ method: 'POST', headers: SAME, cookie, body: { input: {} } }), { params: Promise.resolve({ name }) });

  it('unauthenticated: identical status and body for a real and a made-up name', async () => {
    const r = await routeWith(makeFakeSql().sql);
    const a = await post(r, 'session.revoke');
    const b = await post(r, 'no.such.action');
    assert.equal(a.status, 401);
    assert.deepEqual([b.status, b.body], [a.status, a.body]);
  });

  it('cross-origin is still refused first, for either name', async () => {
    const r = await routeWith(makeFakeSql().sql);
    for (const n of ['session.revoke', 'no.such.action']) {
      const res = await r.POST(makeReq({ method: 'POST', body: { input: {} } }), { params: Promise.resolve({ name: n }) });
      assert.deepEqual([res.status, res.body.error], [403, 'cross_origin']);
    }
  });

  it('authenticated viewer: 404 for a made-up name, 403 for an action above their role', async () => {
    const w = makeFakeSql();
    const s = await sessions.createSession(w.sql, { login: 'vic', role: 'viewer' }, bind);
    const r = await routeWith(w.sql);
    const miss = await post(r, 'no.such.action', s.data.token);
    const high = await post(r, 'session.revoke', s.data.token);
    assert.deepEqual([miss.status, miss.body.error], [404, 'unknown_action']);
    assert.deepEqual([high.status, high.body.error], [403, 'forbidden']);
  });
});

describe('executeAction: an effect that changes no rows is never a success (Doctrine #1)', () => {
  /** The race: the row changes between load and commit (a worker claims the job, another operator revokes). */
  const raceBeforeCommit = (w, mutate) => {
    const real = w.sql.transaction;
    w.sql.transaction = async (list) => { mutate(); return real(list); };
  };

  it('guarded UPDATE matches zero rows: 409 nothing_changed, no audit row, no event, nothing changed', async () => {
    const w = await world();
    raceBeforeCommit(w, () => { w.db.sessions.get(w.victim.id).revoked_at = 'by-someone-else'; });
    const r = await run(w, 'operator', { sessionId: w.victim.id });
    assert.deepEqual([r.ok, r.status, r.error], [false, 409, 'nothing_changed']);
    assert.match(r.reason, /nothing was changed and nothing was recorded/);
    assert.equal(w.db.audit.length, 0, 'no audit row for a change that did not happen');
    assert.equal(w.db.events.length, 0, 'no event');
    assert.equal(w.db.sessions.get(w.victim.id).revoked_at, 'by-someone-else', 'the other writer\'s state is untouched');
  });

  it('CONTROL: the same action with the row still matching succeeds with exactly one audit row', async () => {
    const w = await world();
    const r = await run(w, 'operator', { sessionId: w.victim.id });
    assert.equal(r.ok, true);
    assert.equal(w.db.audit.length, 1);
    assert.equal(w.db.events.length, 1);
    assert.ok(w.db.sessions.get(w.victim.id).revoked_at !== null);
  });

  it('a refusal is not retried as a chain race: one attempt, no audit read loop', async () => {
    const w = await world();
    let txs = 0;
    const real = w.sql.transaction;
    w.sql.transaction = async (l) => { txs += 1; w.db.sessions.get(w.victim.id).revoked_at = 'x'; return real(l); };
    assert.equal((await run(w, 'operator', { sessionId: w.victim.id })).status, 409);
    assert.equal(txs, 1);
  });

  it('an insert-style action (rowExpectation not-applicable, no expectRows) is unaffected', async () => {
    const w = await world();
    const { defineAction } = actions;
    const ins = defineAction({
      name: 'widgets.add', role: 'operator', stepUp: false, effects: [], rowExpectation: 'not-applicable',
      validate: (i) => ({ ok: true, value: i }), load: async () => ({ state: 'ok', data: {} }),
      blastRadius: () => 'adds 1 widget', describe: () => 'add widget',
      apply: (sql) => ({ queries: [sql`INSERT INTO widgets (a) VALUES (${1})`], after: { added: true } }),
    });
    const r = await actions.executeAction('widgets.add', {}, actor('operator'), { sql: w.sql, now: T0, env, registry: [ins] });
    assert.equal(r.ok, true);
    assert.equal(w.db.audit.length, 1);
  });

  it('declaring "checked" but building no expectRows statement is refused before anything is sent', async () => {
    const w = await world();
    const liar = actions.defineAction({
      name: 'widgets.lie', role: 'operator', stepUp: false, effects: [], rowExpectation: 'checked',
      validate: (i) => ({ ok: true, value: i }), load: async () => ({ state: 'ok', data: {} }),
      blastRadius: () => 'x', describe: () => 'x',
      apply: (sql) => ({ queries: [sql`UPDATE widgets SET a = ${1}`], after: {} }),
    });
    const r = await actions.executeAction('widgets.lie', {}, actor('operator'), { sql: w.sql, now: T0, env, registry: [liar] });
    assert.deepEqual([r.ok, r.status, r.error], [false, 500, 'invalid_action']);
    assert.equal(w.db.audit.length, 0);
  });

  it('registryProblems flags a live action with no rowExpectation; a declared one and the real registry are clean', () => {
    const { registryProblems } = loadControl('app/lib/control/actions/registry.ts');
    const base = { name: 'a.b', role: 'operator', stepUp: false, effects: [], blastRadius: () => 'x' };
    assert.match(registryProblems([base])[0], /rowExpectation is missing/);
    assert.deepEqual(registryProblems([{ ...base, rowExpectation: 'checked' }]), []);
    assert.deepEqual(registryProblems([{ ...base, status: 'declared' }]), []);
    assert.deepEqual(registryProblems([actions.sessionRevoke]), []);
  });

  it('expectRows builds the in-transaction check: exact SQL shape, exactly-N variant, no own RETURNING', () => {
    const { expectRows } = loadControl('app/lib/control/contracts.ts');
    const seen = [];
    const sql = { query: (t, v) => { const q = { t, v }; seen.push(q); return q; } };
    expectRows(sql)`UPDATE a SET b = ${1} WHERE c = ${2};`;
    assert.match(seen[0].t, /^WITH control_expect AS \(UPDATE a SET b = \$1 WHERE c = \$2 RETURNING 1\) SELECT CASE WHEN \(SELECT count\(\*\) FROM control_expect\) >= 1 THEN 1 ELSE/);
    assert.deepEqual(seen[0].v, [1, 2]);
    expectRows(sql, { exactly: 2 })`DELETE FROM a`;
    assert.match(seen[1].t, /\) = 2 THEN 1 ELSE/);
    assert.throws(() => expectRows(sql)`UPDATE a SET b = 1 RETURNING id`, /RETURNING/);
  });
});
