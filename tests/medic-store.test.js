// =============================================================================
// MEDIC STORE TEST — website/app/lib/medic/store.js
// =============================================================================
// Board/runs/actions/controls persistence for the platform medic. Mock `sql`
// in the audit-log-store.test.js style — no network, no DB.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const store = require('../website/app/lib/medic/store');
const ledger = require('./helpers/schema-ledger');

// The tables are created by the migration runner (ADR-003): the store only asks the ledger.
beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());

function makeMockSql() {
  const state = {
    board: new Map(), // case_id → row
    runs: [],
    actions: [],
    controls: new Map(),
  };

  async function tagged(strings, ...values) {
    let text = '';
    for (let i = 0; i < strings.length; i++) {
      text += strings[i];
      if (i < values.length) text += `$${i + 1}`;
    }
    const lower = text.toLowerCase();

    if (lower.includes('insert into medic_board') && lower.includes('unnest(')) {
      const [ids, statuses, reasons, evidences, times, reds] = values;
      ids.forEach((id, i) => {
        const existing = state.board.get(id);
        state.board.set(id, {
          case_id: id, status: statuses[i], reason: reasons[i], evidence_json: evidences[i], checked_at: new Date(times[i]),
          red_since: statuses[i] === 'fail' ? (existing && existing.red_since) || new Date(reds[i]) : null,
        });
      });
      return [];
    }

    if (lower.includes('insert into medic_controls')) {
      const [key, next, , expected] = values;
      const held = state.controls.get(key);
      if (lower.includes('where medic_controls.value')) {
        if (held !== undefined && held !== expected) return [];
        state.controls.set(key, next);
        return [{ key }];
      }
      state.controls.set(key, next);
      return [];
    }

    if (lower.includes('insert into medic_board')) {
      const [caseId, status, reason, evidenceJson, now, redSinceInsert] = values;
      const existing = state.board.get(caseId);
      const redSince =
        status === 'fail'
          ? (existing && existing.red_since) || redSinceInsert || now
          : null;
      state.board.set(caseId, {
        case_id: caseId,
        status,
        reason,
        evidence_json: evidenceJson,
        checked_at: now,
        red_since: redSince,
      });
      return [];
    }

    if (lower.includes('from medic_board')) {
      const site = lower.includes('not like') ? false : lower.includes(' like ');
      return [...state.board.values()]
        .filter((r) => (lower.includes(' like ') ? r.case_id.startsWith('site:') === site : true))
        .sort((a, b) => a.case_id.localeCompare(b.case_id));
    }

    if (lower.includes('insert into medic_runs')) {
      const [startedAt] = values;
      const id = state.runs.length + 1;
      state.runs.push({ id, started_at: startedAt });
      return [{ id }];
    }

    if (lower.includes('update medic_runs')) {
      const run = state.runs.find((r) => r.id === values[5]);
      if (run) Object.assign(run, { finished: true });
      return [];
    }

    if (lower.includes('from medic_runs')) {
      const ordered = [...state.runs].sort((a, b) => b.id - a.id);
      const offset = lower.includes('offset 1') ? 1 : 0;
      return ordered.slice(offset, offset + 1).map((r) => ({ started_at: r.started_at }));
    }

    if (lower.includes('insert into medic_actions')) {
      const [runId, caseId, actionId, status, detailJson, createdAt] = values;
      state.actions.push({
        id: state.actions.length + 1,
        run_id: runId,
        case_id: caseId,
        action_id: actionId,
        status,
        detail_json: detailJson,
        created_at: createdAt,
      });
      return [];
    }

    if (lower.includes('from medic_actions')) {
      const [caseId, actionId] = values;
      const match = [...state.actions]
        .reverse()
        .find((a) => a.case_id === caseId && a.action_id === actionId && a.status === 'done');
      return match ? [{ created_at: match.created_at }] : [];
    }

    if (lower.includes('from medic_controls')) {
      const [key] = values;
      const value = state.controls.get(key);
      return value === undefined ? [] : [{ value }];
    }

    throw new Error(`mock sql: unrecognised statement: ${text.slice(0, 80)}`);
  }

  tagged.state = state;
  return tagged;
}

describe('medic store — board verdicts', () => {
  let sql;
  beforeEach(() => {
    sql = makeMockSql();
  });

  it('red_since is set on the FIRST fail and preserved across consecutive fails', async () => {
    const t1 = new Date('2026-10-09T10:00:00Z');
    const t2 = new Date('2026-10-09T11:00:00Z');
    await store.recordCaseVerdict(sql, { caseId: 'queue:drain', status: 'fail', reason: 'stuck', now: t1 });
    await store.recordCaseVerdict(sql, { caseId: 'queue:drain', status: 'fail', reason: 'still stuck', now: t2 });
    const board = await store.readBoard(sql);
    assert.equal(board[0].redSince.toISOString?.() ?? board[0].redSince, t1.toISOString());
    assert.equal(board[0].reason, 'still stuck');
  });

  it('a pass clears red_since', async () => {
    const t1 = new Date('2026-10-09T10:00:00Z');
    await store.recordCaseVerdict(sql, { caseId: 'queue:drain', status: 'fail', reason: 'stuck', now: t1 });
    await store.recordCaseVerdict(sql, { caseId: 'queue:drain', status: 'pass', reason: 'drained', now: new Date() });
    const board = await store.readBoard(sql);
    assert.equal(board[0].status, 'pass');
    assert.equal(board[0].redSince, null);
  });

  it('rejects an unknown verdict status — the third state is deliberate, not open-ended', async () => {
    await assert.rejects(
      store.recordCaseVerdict(sql, { caseId: 'x', status: 'green', reason: '' }),
      /unknown case status/,
    );
  });
});

describe('medic store — schema behind or unreadable (control: not checked, never a query)', () => {
  it('ensureMedicTables and lastRunStartedAt throw schema_not_checked and issue no statement', async () => {
    const sql = makeMockSql();
    let seen = 0;
    const counted = (...a) => { seen += 1; return sql(...a); };
    ledger.at(0);
    await assert.rejects(() => store.ensureMedicTables(counted), (e) => e.code === 'schema_not_checked' && /schema at 0, needs 1/.test(e.message));
    await assert.rejects(() => store.lastRunStartedAt(counted), (e) => e.code === 'schema_not_checked');
    ledger.unreadable();
    await assert.rejects(() => store.ensureMedicTables(counted), /ledger unreadable/);
    assert.equal(seen, 0);
    assert.doesNotMatch(require('node:fs').readFileSync(require.resolve('../website/app/lib/medic/store'), 'utf8'), /CREATE\s+TABLE/i);
  });

  it('schema current: ensureMedicTables is a no-op that issues no statement', async () => {
    let seen = 0;
    await store.ensureMedicTables(() => { seen += 1; });
    assert.equal(seen, 0);
  });
});

describe('medic store — controls and actions', () => {
  let sql;
  beforeEach(() => {
    sql = makeMockSql();
  });

  it('autopilot defaults ON when no controls row exists', async () => {
    assert.equal(await store.autopilotEnabled(sql), true);
  });

  it("autopilot is off ONLY when the row says exactly 'off'", async () => {
    sql.state.controls.set(store.CONTROL_AUTOPILOT, 'off');
    assert.equal(await store.autopilotEnabled(sql), false);
    sql.state.controls.set(store.CONTROL_AUTOPILOT, 'OFF');
    assert.equal(await store.autopilotEnabled(sql), true);
  });

  it('lastActionAt reads only done actions for the case+action pair', async () => {
    const t = new Date('2026-10-09T09:00:00Z');
    await store.recordAction(sql, { runId: 1, caseId: 'a', actionId: 'escalate', status: 'failed', detail: null, now: t });
    assert.equal(await store.lastActionAt(sql, { caseId: 'a', actionId: 'escalate' }), null);
    await store.recordAction(sql, { runId: 1, caseId: 'a', actionId: 'escalate', status: 'done', detail: null, now: t });
    const got = await store.lastActionAt(sql, { caseId: 'a', actionId: 'escalate' });
    assert.equal(got.toISOString(), t.toISOString());
  });

  it('rejects an unknown action status', async () => {
    await assert.rejects(
      store.recordAction(sql, { runId: 1, caseId: 'a', actionId: 'x', status: 'maybe', detail: null }),
      /unknown action status/,
    );
  });
});

module.exports = { makeMockSql };
