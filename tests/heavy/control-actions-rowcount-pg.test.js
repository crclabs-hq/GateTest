// =============================================================================
// THE ACTION EXECUTOR'S ROW CHECK ON A REAL POSTGRES (Doctrine #1)
// =============================================================================
// An action's guarded UPDATE that matches zero rows (the row changed between
// load and commit) must not write an audit row or an event nor answer success.
// tests/control-actions.test.js proves the executor's mapping against a fake
// that emulates the check; only a real database can prove the SQL itself:
//   - the expectRows wrapper is valid SQL and does not fire at plan time
//   - zero rows aborts the WHOLE transaction (effect, audit row, event)
//   - the check is evaluated inside the transaction, so the race is closed
// pg-local has no transaction object, so the Sql adapter below runs a batch as
// one psql script (BEGIN; ...; COMMIT;) with ON_ERROR_STOP=1: an error ends the
// session and the server rolls the open transaction back, as the Neon batch does.
// When no PostgreSQL 16+ is installed the suite says NOT CHECKED, never a pass;
// GATETEST_REQUIRE_PG=1 (the merge gate) turns that into a failure.
// =============================================================================

'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg, bindStatement } = require('../helpers/pg-local');
const { loadControl, WEB, KEY } = require('../control-harness');

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# control-actions-rowcount-pg: ${skip}\n`);

const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

const T0 = new Date('2026-10-31T10:00:00Z');
const actor = { login: 'craig', role: 'operator', sessionId: 's'.repeat(64), ip: '203.0.113.7', ua: 'UA-1' };

function neonLike() {
  const parse = (rows) => rows.map((r) => {
    const o = { ...r };
    for (const k of ['before_state', 'after_state', 'data']) {
      if (typeof o[k] === 'string') { try { o[k] = JSON.parse(o[k]); } catch { /* plain text */ } }
    }
    return o;
  });
  const params = (values) => values.map((v) => (v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : String(v)));
  const lazy = (text, values) => {
    const strings = text.split(/\$\d+/);
    return {
      text, values,
      exec: () => pg.sql(strings, ...values).then(parse),
      then: (a, b) => pg.sql(strings, ...values).then(parse).then(a, b),
    };
  };
  const sql = (strings, ...values) => lazy(strings.reduce((t, s, i) => t + (i ? `$${i}` : '') + s, ''), values);
  sql.query = (text, values = []) => lazy(text, values);
  sql.transaction = async (list) => {
    const body = list.map((q) => bindStatement(q.text, params(q.values)).text).join('');
    const r = await pg.runScript(`BEGIN;\n${body}COMMIT;\n`);
    if (r.code !== 0) throw new Error(`transaction rolled back: ${r.err.trim()}`);
    return list.map(() => []);
  };
  return sql;
}

suite('action executor row check on a real PostgreSQL', () => {
  const migrate = loadControl('app/lib/control/migrate.ts');
  const sessions = loadControl('app/lib/control/session.ts');
  const actions = loadControl('app/lib/control/actions.ts');
  const contracts = loadControl('app/lib/control/contracts.ts');
  const env = { CONTROL_AUDIT_KEY: KEY };
  const sql = skip ? null : neonLike();
  after(() => { if (!skip) pg.stop(); });

  const grant = async () => ({ ok: true });
  const count = async (t) => Number((await pg.sql([`SELECT count(*) AS n FROM ${t}`]))[0].n);
  const victim = async (login) => (await sessions.createSession(sql, { login, role: 'viewer' }, { ua: 'UA-1', ip: '203.0.113.7', now: T0 })).data;
  const revokedAt = async (id) => (await pg.sql`SELECT revoked_at FROM control_sessions WHERE id = ${id}`)[0].revoked_at;
  const exec = (id, s) => actions.executeAction('session.revoke', { sessionId: id }, actor, { sql: s, now: T0, env, consumeStepUpGrant: grant });

  it('migrations apply', async () => {
    const m = await migrate.ensureMigrated(sql, { dir: path.join(WEB, 'migrations') });
    assert.equal(m.state, 'ok', m.reason);
  });

  it('CONTROL: the row still matches, so the revoke lands with one audit row and one event', async () => {
    const v = await victim('eve');
    const [a0, e0] = [await count('control_audit'), await count('control_events')];
    const r = await exec(v.id, sql);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(await revokedAt(v.id), 'revoked');
    assert.equal(await count('control_audit'), a0 + 1);
    assert.equal(await count('control_events'), e0 + 1);
  });

  it('RACE: another writer revokes between load and commit: 409 nothing_changed, no audit row, no event, their state stands', async () => {
    const v = await victim('mallory');
    const [a0, e0] = [await count('control_audit'), await count('control_events')];
    const racing = (...a) => sql(...a);
    Object.assign(racing, sql);
    racing.transaction = async (list) => {
      await pg.sql`UPDATE control_sessions SET revoked_at = ${'2026-10-31T09:59:59Z'} WHERE id = ${v.id}`;
      return sql.transaction(list);
    };
    const r = await exec(v.id, racing);
    assert.deepEqual([r.ok, r.status, r.error], [false, 409, 'nothing_changed'], JSON.stringify(r));
    assert.equal(await count('control_audit'), a0, 'no audit row');
    assert.equal(await count('control_events'), e0, 'no event');
    assert.match(String(await revokedAt(v.id)), /2026-10-31/, 'the racer write stands');
  });

  it('exactly-N: a delete that removes 1 row when 2 were promised aborts and keeps the row (control: the exact count commits)', async () => {
    await pg.sql`CREATE TABLE rc_probe (a int)`;
    await pg.sql`INSERT INTO rc_probe VALUES (1), (2)`;
    const bad = contracts.expectRows(sql, { exactly: 2 })`DELETE FROM rc_probe WHERE a = ${1}`;
    await assert.rejects(() => sql.transaction([bad]), /control_expected_rows_not_met:1/);
    assert.equal(await count('rc_probe'), 2, 'rolled back');
    const good = contracts.expectRows(sql, { exactly: 2 })`DELETE FROM rc_probe WHERE a > ${0}`;
    await sql.transaction([good]);
    assert.equal(await count('rc_probe'), 0);
  });
});
