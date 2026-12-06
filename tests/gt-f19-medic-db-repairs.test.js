'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  MAX_ROWS_PER_ACTION,
  MEDIC_DB_REPAIR_ACTIONS,
  listAllowedMedicDbRepairs,
  createCooldownState,
  executeBoundedMedicRepair,
} = require('../src/core/medic-db-repairs');

const NOW = Date.parse('2026-12-04T12:00:00.000Z');

function createSlotDb(staleCount, freshCount) {
  const calls = [];
  const slots = [];
  for (let i = 0; i < staleCount; i += 1) {
    slots.push({ slot: i + 1, job_id: i + 100, attempts: 1, claimed_at: NOW - 600_000 - i * 1000 });
  }
  for (let i = 0; i < freshCount; i += 1) {
    slots.push({ slot: staleCount + i + 1, job_id: staleCount + i + 100, attempts: 1, claimed_at: NOW - 30_000 });
  }
  const sql = {
    async query(text, params) {
      calls.push({ text, params });
      const cutoffMs = Date.parse(params[0]);
      const stale = slots.filter((s) => s.job_id !== null && s.claimed_at < cutoffMs).slice(0, params[1]);
      if (text.startsWith('SELECT COUNT')) return { rows: [{ count: stale.length }] };
      for (const row of stale) { row.job_id = null; row.attempts = null; row.claimed_at = null; }
      return { rows: stale.map((r) => ({ slot: r.slot })), rowCount: stale.length };
    },
  };
  return { sql, slots, calls };
}

describe('GT-F.19 medic Rung (b) bounded DB repair actions', () => {
  it('exposes the three frozen allow-listed Rung (b) actions with hard ceiling 50', () => {
    assert.equal(MAX_ROWS_PER_ACTION, 50);
    assert.deepEqual(listAllowedMedicDbRepairs(), [
      'reclaim_expired_scan_slots',
      'dead_letter_exhausted_scans',
      'prune_expired_admin_sessions',
    ]);
    assert.ok(Object.isFrozen(MEDIC_DB_REPAIR_ACTIONS));
  });

  it('Control 1: allow-listed reclaim_expired_scan_slots runs parameterized LIMIT 10 SQL, updates <= 10 rows, records audit receipt', async () => {
    const db = createSlotDb(18, 2);
    const res = await executeBoundedMedicRepair({
      action: 'reclaim_expired_scan_slots',
      sql: db.sql,
      maxRows: 10,
      now: NOW,
    });
    assert.equal(res.status, 'repaired');
    assert.equal(res.checked, true);
    assert.equal(res.mutated, true);
    assert.equal(res.affectedRows, 10);
    assert.equal(db.calls.length, 1);
    assert.match(db.calls[0].text, /LIMIT \$2/);
    assert.deepEqual(db.calls[0].params, [new Date(NOW - 180_000).toISOString(), 10]);
    assert.equal(db.slots.filter((s) => s.job_id !== null).length, 10);
    assert.deepEqual(res.receipt, {
      rung: 'b',
      action: 'reclaim_expired_scan_slots',
      status: 'repaired',
      dryRun: false,
      maxRows: 10,
      maxAllowed: 50,
      affectedRows: 10,
      executedAt: '2026-12-04T12:00:00.000Z',
    });
  });

  it('Control 1b: dead_letter_exhausted_scans and prune_expired_admin_sessions run parameterized bounded SQL', async () => {
    const calls = [];
    const sqlFn = async (text, params) => {
      calls.push({ text, params });
      return [{ id: 1 }, { id: 2 }, { id: 3 }];
    };
    const dl = await executeBoundedMedicRepair({
      action: 'dead_letter_exhausted_scans',
      sql: sqlFn,
      maxRows: 15,
      maxAttempts: 4,
      now: NOW,
    });
    assert.equal(dl.status, 'repaired');
    assert.equal(dl.affectedRows, 3);
    assert.match(calls[0].text, /status = 'dead'/);
    assert.match(calls[0].text, /completed_at = NOW\(\)/);
    assert.match(calls[0].text, /UPDATE scan_slots s SET job_id = NULL, attempts = NULL, claimed_at = NULL/);
    assert.match(calls[0].text, /LIMIT \$2/);
    assert.deepEqual(calls[0].params, [4, 15]);

    const pr = await executeBoundedMedicRepair({
      action: 'prune_expired_admin_sessions',
      sql: sqlFn,
      maxRows: 20,
      now: NOW,
    });
    assert.equal(pr.status, 'repaired');
    assert.equal(pr.affectedRows, 3);
    assert.match(calls[1].text, /DELETE FROM admin_sessions/);
    assert.match(calls[1].text, /LIMIT \$2/);
    assert.deepEqual(calls[1].params, [new Date(NOW).toISOString(), 20]);
  });

  it('Control 2: bound exceeded (maxRows > 50 or invalid) and unlisted actions refused with 0 DB calls', async () => {
    const db = createSlotDb(5, 0);
    for (const badRows of [500, 51, 0, -5, 1.5, Number.NaN]) {
      const over = await executeBoundedMedicRepair({
        action: 'reclaim_expired_scan_slots', sql: db.sql, maxRows: badRows, now: NOW,
      });
      assert.equal(over.status, 'refused');
      assert.equal(over.reason, 'bound_exceeded');
      assert.equal(over.checked, false);
      assert.equal(over.mutated, false);
    }
    for (const badAction of ['drop_table', 'SELECT 1', 'constructor', '__proto__', null]) {
      const unlisted = await executeBoundedMedicRepair({
        action: badAction, sql: db.sql, maxRows: 10, now: NOW,
      });
      assert.equal(unlisted.status, 'refused');
      assert.equal(unlisted.reason, 'unlisted_action');
      assert.equal(unlisted.checked, false);
      assert.equal(unlisted.mutated, false);
    }
    assert.equal(db.calls.length, 0, 'zero DB calls on refused requests');
  });

  it('Control 3: dryRun inspects without mutating or tripping cooldown; second live call in window returns cooldown_active', async () => {
    const db = createSlotDb(12, 0);
    const cooldownState = createCooldownState();
    const base = { action: 'reclaim_expired_scan_slots', sql: db.sql, maxRows: 8, cooldownState, cooldownMs: 300_000 };

    const dry = await executeBoundedMedicRepair({ ...base, dryRun: true, now: NOW });
    assert.equal(dry.status, 'dry_run');
    assert.equal(dry.checked, true);
    assert.equal(dry.mutated, false);
    assert.equal(dry.affectedRows, 8);
    assert.equal(db.slots.filter((s) => s.job_id !== null).length, 12, 'dryRun must not mutate slots');

    const first = await executeBoundedMedicRepair({ ...base, now: NOW });
    assert.equal(first.status, 'repaired');
    assert.equal(first.affectedRows, 8);

    const second = await executeBoundedMedicRepair({ ...base, now: NOW + 60_000 });
    assert.equal(second.status, 'cooldown_active');
    assert.equal(second.checked, false);
    assert.equal(second.mutated, false);
    assert.equal(second.retryAfterMs, 240_000);
    assert.equal(db.calls.length, 2, 'cooldown refusal must not call DB');

    const afterWindow = await executeBoundedMedicRepair({ ...base, now: NOW + 300_000 });
    assert.equal(afterWindow.status, 'repaired');
    assert.equal(afterWindow.affectedRows, 4, 'reclaims remaining 4 stale slots after cooldown expires');
  });

  it('Control 4: missing, failing, or unreadable DB returns honest not_checked without consuming cooldown', async () => {
    const cooldownState = {};
    const missing = await executeBoundedMedicRepair({
      action: 'prune_expired_admin_sessions', sql: null, cooldownState, now: NOW,
    });
    assert.equal(missing.status, 'not_checked');
    assert.equal(missing.checked, false);
    assert.equal(missing.reason, 'sql_unavailable');

    const failing = await executeBoundedMedicRepair({
      action: 'prune_expired_admin_sessions',
      sql: { async query() { throw new Error('connection refused'); } },
      cooldownState,
      now: NOW,
    });
    assert.equal(failing.status, 'not_checked');
    assert.equal(failing.checked, false);
    assert.equal(failing.reason, 'sql_error');
    assert.match(failing.error, /connection refused/);
    assert.equal(cooldownState.prune_expired_admin_sessions, undefined, 'failed DB call must not consume cooldown');

    const unreadable = await executeBoundedMedicRepair({
      action: 'prune_expired_admin_sessions', sql: async () => null, now: NOW,
    });
    assert.equal(unreadable.status, 'not_checked');
    assert.equal(unreadable.checked, false);
    assert.equal(unreadable.reason, 'unreadable_result');
  });
});

describe('GT-F.19 production wiring into website/app/lib/medic/repair-registry.js', () => {
  const { REPAIR_ACTIONS, actionsForCase, executeBoundedDbRepair } = require('../website/app/lib/medic/repair-registry');

  it('registers all 3 allow-listed Rung (b) actions and wires worker:liveness + queue:drain decision table', () => {
    for (const id of ['reclaim-expired-scan-slots', 'dead-letter-exhausted-scans', 'prune-expired-admin-sessions']) {
      assert.equal(REPAIR_ACTIONS[id].id, id);
      assert.equal(typeof REPAIR_ACTIONS[id].execute, 'function');
    }
    assert.deepEqual(actionsForCase('worker:liveness'), ['rerun-probe', 'reclaim-expired-scan-slots', 'escalate']);
    assert.deepEqual(actionsForCase('queue:drain'), ['rerun-probe', 'dead-letter-exhausted-scans', 'escalate']);
  });

  it('Control pair: live bounded repair re-probes to pass; over-bound, unlisted, cooldown, and missing .query fail closed', async () => {
    const db = createSlotDb(6, 1);
    const cooldownState = createCooldownState();
    let reprobed = 0;
    const ok = await REPAIR_ACTIONS['reclaim-expired-scan-slots'].execute(
      { sql: db.sql, now: new Date(NOW), dbRepairCooldownState: cooldownState },
      { caseId: 'worker:liveness', maxRows: 10, runProbe: async () => { reprobed += 1; return { status: 'pass', reason: 'cleared' }; } },
    );
    assert.equal(ok.status, 'done');
    assert.equal(ok.detail.affectedRows, 6);
    assert.equal(ok.verdict.status, 'pass');
    assert.equal(reprobed, 1);

    const cooled = await REPAIR_ACTIONS['reclaim-expired-scan-slots'].execute(
      { sql: db.sql, now: new Date(NOW + 10_000), dbRepairCooldownState: cooldownState },
      { caseId: 'worker:liveness', maxRows: 10 },
    );
    assert.equal(cooled.status, 'skipped');
    assert.equal(cooled.detail.reason, 'cooldown_active');

    const over = await REPAIR_ACTIONS['reclaim-expired-scan-slots'].execute(
      { sql: db.sql, now: new Date(NOW + 400_000), dbRepairCooldownState: cooldownState },
      { caseId: 'worker:liveness', maxRows: 51 },
    );
    assert.equal(over.status, 'failed');
    assert.equal(over.detail.reason, 'bound_exceeded');

    const unlisted = await executeBoundedDbRepair('drop_table', 'drop-table', { sql: db.sql, now: new Date(NOW) }, {});
    assert.equal(unlisted.status, 'failed');
    assert.equal(unlisted.detail.reason, 'unlisted_action');

    const noQuery = await REPAIR_ACTIONS['prune-expired-admin-sessions'].execute(
      { sql: async () => [], now: new Date(NOW) },
      { caseId: 'platform:readiness' },
    );
    assert.equal(noQuery.status, 'failed');
    assert.equal(noQuery.detail.reason, 'sql_unavailable');
  });
});

describe('GT-F.19 real migration schema parity & PostgreSQL 16 verification', () => {
  const ROOT = path.resolve(__dirname, '..');
  const baseline = fs.readFileSync(path.join(ROOT, 'website/migrations/schema/0001_baseline.sql'), 'utf8');
  const idx0002 = fs.readFileSync(path.join(ROOT, 'website/migrations/schema/0002_scan_queue_terminal_index.sql'), 'utf8');

  function tableColumns(sqlText, table) {
    const m = new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\s*\\(([\\s\\S]*?)\\n\\)`, 'i').exec(sqlText);
    assert.ok(m, `table ${table} must exist in 0001_baseline.sql`);
    return new Set(
      m[1].split('\n').map((l) => l.trim()).filter((l) => l && !/^(?:CHECK|PRIMARY|UNIQUE|CONSTRAINT|FOREIGN)\b/i.test(l))
        .map((l) => l.split(/\s+/)[0]),
    );
  }

  it('every generated SQL query uses only real columns and statuses from 0001_baseline.sql + 0002_scan_queue_terminal_index.sql', () => {
    const slotCols = tableColumns(baseline, 'scan_slots');
    const queueCols = tableColumns(baseline, 'scan_queue');
    const sessCols = tableColumns(baseline, 'admin_sessions');
    assert.ok(idx0002.includes("'dead'"), '0002 index pins dead terminal status');

    for (const [id, spec] of Object.entries(MEDIC_DB_REPAIR_ACTIONS)) {
      for (const dryRun of [true, false]) {
        const { text } = spec.buildQuery({ nowMs: NOW, maxRows: 10, staleMs: 180_000, maxAttempts: 5, dryRun });
        assert.doesNotMatch(text, /\b(?:heartbeat_at|finished_at|retrying|dead_letter)\b/, `${id} (${dryRun}) used non-existent schema token`);
      }
    }
    for (const col of ['slot', 'job_id', 'attempts', 'claimed_at']) assert.ok(slotCols.has(col), `scan_slots.${col}`);
    for (const col of ['id', 'status', 'attempts', 'completed_at']) assert.ok(queueCols.has(col), `scan_queue.${col}`);
    for (const col of ['jti', 'expires_at']) assert.ok(sessCols.has(col), `admin_sessions.${col}`);
  });

  const { startLocalPg } = require('./helpers/pg-local');
  const pg = startLocalPg();
  const pgRequired = process.env.GATETEST_REQUIRE_PG === '1';
  after(async () => {
    if (pg.available) {
      const { closePools } = require('../website/app/lib/db-driver');
      await closePools();
      pg.stop();
    }
  });
  const pgSuite = pg.available
    ? describe
    : (name) => describe(name, () => {
      it(`NOT CHECKED when local PostgreSQL is absent (${pg.reason})`, () => {
        if (pgRequired) assert.fail(`GATETEST_REQUIRE_PG=1 but NOT CHECKED: ${pg.reason}`);
        assert.equal(pg.available, false);
        assert.ok(typeof pg.reason === 'string' && pg.reason.length > 0);
      });
    });

  pgSuite('PostgreSQL 16 live execution', () => {
    it('executes all 3 Rung (b) repairs (dryRun + live) against a real migrated PostgreSQL 16 database', async () => {
      const { runMigrations } = require('../website/app/lib/migrate/runner');
      const { fromSql } = require('../website/app/lib/migrate/adapter');
      const { createSql } = require('../website/app/lib/db-driver');
      const sql = createSql(pg.url, {}, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
      await runMigrations(fromSql(sql), path.join(ROOT, 'website/migrations/schema'));
      const oldTs = new Date(NOW - 600_000);
      const freshTs = new Date(NOW - 10_000);

      await sql`INSERT INTO scan_queue (event_id, repository, sha, status, attempts) VALUES ('ev-1', 'o/r', 'aaa', 'running', 5), ('ev-2', 'o/r', 'bbb', 'running', 1)`;
      const qRows = await sql`SELECT id, event_id FROM scan_queue ORDER BY id ASC`;
      const [exId, liveId] = [qRows[0].id, qRows[1].id];
      await sql`INSERT INTO scan_slots (slot, job_id, attempts, claimed_at) VALUES (1, ${exId}, 5, ${oldTs}), (2, ${liveId}, 1, ${oldTs}), (3, 999, 1, ${freshTs})`;
      await sql`INSERT INTO admin_sessions (jti, subject, kind, expires_at) VALUES ('s-old', 'admin', 'session', ${oldTs}), ('s-new', 'admin', 'session', ${new Date(NOW + 600_000)})`;

      const dlDry = await executeBoundedMedicRepair({ action: 'dead_letter_exhausted_scans', sql, maxRows: 10, maxAttempts: 5, dryRun: true, now: NOW });
      assert.deepEqual([dlDry.status, dlDry.affectedRows], ['dry_run', 1]);
      const dlLive = await executeBoundedMedicRepair({ action: 'dead_letter_exhausted_scans', sql, maxRows: 10, maxAttempts: 5, now: NOW });
      assert.deepEqual([dlLive.status, dlLive.affectedRows], ['repaired', 1]);
      const [slot1] = await sql`SELECT job_id, attempts, claimed_at FROM scan_slots WHERE slot = 1`;
      assert.deepEqual([slot1.job_id, slot1.attempts, slot1.claimed_at], [null, null, null]);
      const [deadRow] = await sql`SELECT status, completed_at FROM scan_queue WHERE id = ${exId}`;
      assert.equal(deadRow.status, 'dead');
      assert.ok(deadRow.completed_at instanceof Date);

      const slDry = await executeBoundedMedicRepair({ action: 'reclaim_expired_scan_slots', sql, maxRows: 10, staleMs: 180_000, dryRun: true, now: NOW });
      assert.deepEqual([slDry.status, slDry.affectedRows], ['dry_run', 1]);
      const slLive = await executeBoundedMedicRepair({ action: 'reclaim_expired_scan_slots', sql, maxRows: 10, staleMs: 180_000, now: NOW });
      assert.deepEqual([slLive.status, slLive.affectedRows], ['repaired', 1]);
      const [slot2] = await sql`SELECT job_id FROM scan_slots WHERE slot = 2`;
      const [slot3] = await sql`SELECT job_id FROM scan_slots WHERE slot = 3`;
      assert.equal(slot2.job_id, null);
      assert.equal(Number(slot3.job_id), 999);

      const prDry = await executeBoundedMedicRepair({ action: 'prune_expired_admin_sessions', sql, maxRows: 10, dryRun: true, now: NOW });
      assert.deepEqual([prDry.status, prDry.affectedRows], ['dry_run', 1]);
      const prLive = await executeBoundedMedicRepair({ action: 'prune_expired_admin_sessions', sql, maxRows: 10, now: NOW });
      assert.deepEqual([prLive.status, prLive.affectedRows], ['repaired', 1]);
      const remaining = await sql`SELECT jti FROM admin_sessions`;
      assert.deepEqual(remaining.map((r) => r.jti), ['s-new']);
    });
  });
});
