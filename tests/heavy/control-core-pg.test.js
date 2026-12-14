// =============================================================================
// MISSION CONTROL CORE ON A REAL POSTGRES (ADR-008 stage 0)
// =============================================================================
// tests/control-*.test.js run the migrations runner and the audit chain against
// a fake that only understands statement text. It cannot show the migration SQL
// is VALID, that the plpgsql trigger really refuses UPDATE / DELETE,
// or that the chain's jsonb round-trip leaves the HMAC intact. This file runs
// website/migrations/*.sql through ensureMigrated and the audit module over a
// throwaway PostgreSQL (tests/helpers/pg-local.js: untyped parameters like the
// Neon driver):
//   - every migration applies, and applying again changes nothing
//   - control_audit refuses UPDATE and DELETE
//   - append x3 then verify is clean; a tamper (trigger disabled) is found at its row
// pg-local has no transaction, so the Sql adapter below runs a batch in order;
// the all-or-nothing rollback is the Neon driver's and is covered by the unit
// tests' fake. When no PostgreSQL 16+ is installed the suite says NOT CHECKED,
// never a pass; GATETEST_REQUIRE_PG=1 (the merge gate) turns that into a failure.
// =============================================================================

'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('../helpers/pg-local');
const { loadControl, WEB, KEY } = require('../control-harness');

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# control-core-pg: ${skip}\n`);

const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

/** The Neon calling convention over pg-local: lazy tagged template, query(), transaction(). */
function neonLike() {
  const parse = (rows) => rows.map((r) => {
    const o = { ...r };
    for (const k of ['before_state', 'after_state']) if (typeof o[k] === 'string') o[k] = JSON.parse(o[k]);
    return o;
  });
  const lazy = (strings, values) => ({ exec: () => pg.sql(strings, ...values).then(parse), then: (a, b) => pg.sql(strings, ...values).then(parse).then(a, b) });
  const sql = (strings, ...values) => lazy(strings, values);
  sql.query = (text) => lazy(Object.assign([text], { raw: [text] }), []);
  sql.transaction = async (list) => {
    const out = [];
    for (const q of list) out.push(await q.exec());
    return out;
  };
  return sql;
}

suite('mission control core on a real PostgreSQL', () => {
  const migrate = loadControl('app/lib/control/migrate.ts');
  const audit = loadControl('app/lib/control/audit.ts');
  const dir = path.join(WEB, 'migrations');
  const env = { CONTROL_AUDIT_KEY: KEY };
  const sql = skip ? null : neonLike();
  after(() => { if (!skip) pg.stop(); });

  const entry = (n) => ({
    at: `2026-10-31T10:00:0${n}.000Z`, actor: 'craig', role: 'owner', ip: '203.0.113.7', ua: 'UA-1',
    action: 'session.revoke', inputSha256: 'a'.repeat(64), before: { n, nested: { b: 1, a: [1, 2] } }, after: { n, revoked: true },
  });

  it('every migration applies, and a second run applies nothing', async () => {
    const first = await migrate.ensureMigrated(sql, { dir });
    assert.equal(first.state, 'ok', first.reason);
    assert.ok(first.applied.length >= 7);
    const again = await migrate.ensureMigrated(sql, { dir });
    assert.deepEqual([again.state, again.applied], ['ok', []]);
  });

  it('the unified schema_migrations ledger holds every migration checksum, and the request-time check reads it as current (GT-4.3)', async () => {
    const { listMigrations } = require('../../website/app/lib/migrate/runner');
    const schemaDir = path.join(WEB, 'migrations', 'schema');
    const migrations = listMigrations(schemaDir);
    const rows = await pg.sql`SELECT version, name, checksum FROM schema_migrations ORDER BY version`;
    assert.deepEqual(
      rows.map((r) => [Number(r.version), r.name, r.checksum]),
      migrations.map((m) => [m.version, m.name, m.checksum]),
    );
    migrate.resetConsoleSchemaCache();
    assert.deepEqual(await migrate.consoleSchemaState(sql, { dir }), { state: 'ok' });
    assert.deepEqual((await migrate.readConsoleSchemaStatus(() => sql, { dir, force: true })).status, 'current');
  });

  it('control_audit refuses UPDATE and DELETE (control: INSERT works)', async () => {
    assert.equal((await audit.append(sql, entry(1), env)).state, 'ok');
    await assert.rejects(() => pg.sql`UPDATE control_audit SET actor = ${'mallory'}`, /append-only/);
    await assert.rejects(() => pg.sql`DELETE FROM control_audit`, /append-only/);
  });

  it('the helper keeps a digit-only hash a string (control: a plain integer is a number)', async () => {
    const genesis = '0'.repeat(64);
    const [row] = await pg.sql`SELECT ${genesis}::text AS h, ${42}::bigint AS n`;
    assert.equal(row.h, genesis);
    assert.equal(row.n, 42);
  });

  it('three appends verify clean; a tamper is found at its row', async () => {
    assert.equal((await audit.append(sql, entry(2), env)).state, 'ok');
    assert.equal((await audit.append(sql, entry(3), env)).state, 'ok');
    const clean = await audit.verify(sql, {}, env);
    assert.equal(clean.state, 'ok');
    assert.equal(clean.data.checked, 3);
    assert.equal(clean.data.broken, undefined);
    await pg.sql`ALTER TABLE control_audit DISABLE TRIGGER control_audit_no_change`;
    await pg.sql`UPDATE control_audit SET actor = ${'mallory'} WHERE seq = ${2}`;
    const bad = await audit.verify(sql, {}, env);
    assert.equal(bad.data.broken.seq, 2);
  });

  it('two writers for the same position: the primary key lets exactly one land', async () => {
    const head = await audit.readHead(sql);
    const q = () => audit.insertQuery(sql, KEY, head.data, entry(9));
    const results = await Promise.allSettled([q().exec(), q().exec()]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  });
});
