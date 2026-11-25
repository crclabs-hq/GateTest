// =============================================================================
// MEDIC SWEEP TEST — website/app/lib/medic/run.js
// =============================================================================
// The observe→decide→act→verify→record loop, against the mock sql from
// medic-store.test.js plus injected deliver/fetchJson. Control pairs:
// a real red escalates with a receipt; a flap clears without paging;
// autopilot off observes but only records 'skipped'; the sweep gate and
// the escalate cooldown both hold.
// =============================================================================

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { runMedicSweep } = require('../website/app/lib/medic/run');
const { MEDIC_CASES } = require('../website/app/lib/medic/cases');
const { makeMockSql } = require('./medic-store.test');
const { withQueue, withHealLog, healthyDeps, deepHealth } = require('./helpers/medic-deps');

describe('medic sweep — healthy platform', () => {
  it('every case passes, no actions fire, the run is recorded', async () => {
    const sql = withQueue(makeMockSql(), { queued: 0 });
    const summary = await runMedicSweep(healthyDeps(sql));
    assert.equal(summary.ran, true);
    assert.equal(summary.casesTotal, MEDIC_CASES.length);
    assert.equal(summary.reds, 0);
    assert.equal(summary.notChecked, 0);
    assert.equal(sql.state.actions.length, 0);
    assert.equal(sql.state.runs.length, 1);
  });

  it('a second sweep inside the gate window does not run', async () => {
    const sql = withQueue(makeMockSql(), { queued: 0 });
    const deps = healthyDeps(sql);
    await runMedicSweep(deps);
    const second = await runMedicSweep({ ...deps, now: new Date('2026-10-09T12:10:00Z') });
    assert.equal(second.ran, false);
    assert.equal(second.reason, 'swept recently');
    assert.equal(sql.state.runs.length, 1);
  });
});

describe('medic sweep — a real red escalates with a receipt', () => {
  let sql;
  let delivered;
  beforeEach(() => {
    sql = withQueue(makeMockSql(), { queued: 0 });
    delivered = [];
  });

  function redReadinessDeps(extra = {}) {
    return healthyDeps(sql, {
      fetchJson: async () => deepHealth({ db: 'down' }),
      deliver: async (msg) => {
        delivered.push(msg);
        return { ok: true, id: 'receipt-42', provider: 'resend' };
      },
      ...extra,
    });
  }

  it('fail → rerun-probe (still red) → escalate done with the provider receipt', async () => {
    const summary = await runMedicSweep(redReadinessDeps());
    assert.equal(summary.reds, 1);
    const acts = sql.state.actions.filter((a) => a.case_id === 'platform:readiness');
    assert.deepEqual(
      acts.map((a) => [a.action_id, a.status]),
      [
        ['rerun-probe', 'done'],
        ['escalate', 'done'],
      ],
    );
    const receipt = JSON.parse(acts[1].detail_json);
    assert.equal(receipt.receipt, 'receipt-42');
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].subject, /platform:readiness/);
  });

  it('a refused send is recorded failed — never silently green', async () => {
    await runMedicSweep(
      redReadinessDeps({ deliver: async () => ({ ok: false, error: 'rejected', provider: 'resend' }) }),
    );
    const escalate = sql.state.actions.find((a) => a.action_id === 'escalate');
    assert.equal(escalate.status, 'failed');
    assert.match(escalate.detail_json, /rejected/);
  });

  it('a second red within the cooldown skips the page instead of re-paging', async () => {
    const deps = redReadinessDeps();
    await runMedicSweep(deps);
    // 40 min later: past the 25-min sweep gate, inside the 24h escalate
    // cooldown, and under the 90-min heartbeat threshold (a wider jump
    // legitimately reds medic:heartbeat too — measured, not guessed).
    await runMedicSweep({ ...deps, now: new Date('2026-10-09T12:40:00Z') });
    const escalates = sql.state.actions.filter(
      (a) => a.action_id === 'escalate' && a.case_id === 'platform:readiness',
    );
    assert.deepEqual(
      escalates.map((a) => a.status),
      ['done', 'skipped'],
    );
    assert.equal(delivered.length, 1);
  });
});

describe('medic sweep — flap clearance', () => {
  it('a red that passes on the re-probe records pass and never pages', async () => {
    const sql = withQueue(makeMockSql(), { queued: 0 });
    let calls = 0;
    const deps = healthyDeps(sql, {
      fetchJson: async () => {
        calls += 1;
        return calls === 1 ? deepHealth({ queue: 'down' }) : deepHealth();
      },
      deliver: async () => {
        throw new Error('must not page a flap');
      },
    });
    const summary = await runMedicSweep(deps);
    assert.equal(summary.reds, 0);
    const row = sql.state.board.get('platform:readiness');
    assert.equal(row.status, 'pass');
    const escalates = sql.state.actions.filter((a) => a.action_id === 'escalate');
    assert.equal(escalates.length, 0);
  });
});

describe('medic sweep — autopilot off still observes', () => {
  it('the board updates, every would-be action is recorded skipped, nothing sends', async () => {
    const sql = withQueue(makeMockSql(), { queued: 3, oldestSeconds: 3600, lastClaimSeconds: 3600 });
    sql.state.controls.set('autopilot', 'off');
    let paged = false;
    const summary = await runMedicSweep(
      healthyDeps(sql, {
        fetchJson: async () => deepHealth({ db: 'down' }),
        deliver: async () => {
          paged = true;
          return { ok: true, id: 'x', provider: 'resend' };
        },
      }),
    );
    assert.equal(summary.ran, true);
    assert.ok(summary.reds >= 3, `expected readiness+queue+worker red, got ${summary.reds}`);
    assert.equal(paged, false);
    const statuses = new Set(sql.state.actions.map((a) => a.status));
    assert.deepEqual([...statuses], ['skipped']);
    assert.equal(sql.state.board.get('platform:readiness').status, 'fail');
  });
});

describe('medic sweep — honesty of the third state', () => {
  it('an unreadable scan_queue reports not_checked, never pass, and does not page', async () => {
    const base = makeMockSql();
    async function brokenQueue(strings, ...values) {
      const text = strings.join(' ').toLowerCase();
      if (text.includes('from scan_queue')) throw new Error('relation scan_queue is gone');
      return base(strings, ...values);
    }
    brokenQueue.state = base.state;
    // heal_log (errors:production) is healthy — only scan_queue is gone.
    const broken = withHealLog(brokenQueue);
    let paged = false;
    const summary = await runMedicSweep(
      healthyDeps(broken, {
        deliver: async () => {
          paged = true;
          return { ok: true, id: 'x', provider: 'resend' };
        },
      }),
    );
    assert.equal(summary.ran, true);
    assert.equal(summary.notChecked, 2); // queue:drain + worker:liveness
    assert.equal(summary.reds, 0);
    assert.equal(paged, false);
    assert.equal(broken.state.board.get('queue:drain').status, 'not_checked');
  });

  it('the sweep itself never throws — a broken store reports, not crashes', async () => {
    async function dead() {
      throw new Error('db down');
    }
    const summary = await runMedicSweep(healthyDeps(dead));
    assert.equal(summary.ran, false);
    assert.equal(summary.reason, 'sweep errored');
  });
});
describe('queue:drain — backlog vs stall', () => {
  const { MEDIC_CASES } = require('../website/app/lib/medic/cases.js');
  const drain = MEDIC_CASES.find((c) => c.id === 'queue:drain');
  const run = (row) => drain.probe({ sql: async () => [row] });
  it('old oldest row with a worker active 30 s ago → pass (backlog)', async () => {
    const v = await run({ oldest_seconds: 1000, queued: 12, last_activity_seconds: 30 });
    assert.equal(v.status, 'pass');
  });
  it('old oldest row with activity 1200 s ago or unknown → fail (stall)', async () => {
    assert.equal((await run({ oldest_seconds: 1000, queued: 3, last_activity_seconds: 1200 })).status, 'fail');
    assert.equal((await run({ oldest_seconds: 1000, queued: 3, last_activity_seconds: null })).status, 'fail');
  });
});

describe('platform:readiness agrees with /api/platform-status on what unknown means (ADR-028 Stage 1a)', () => {
  const { computePlatformHealth } = require('../website/app/lib/platform-health');
  const readiness = MEDIC_CASES.find((c) => c.id === 'platform:readiness');
  const judge = (body) => readiness.probe({ fetchJson: async () => body });

  it('control pair: ai unknown is not_checked; ai down and db down are red; all ok is green', async () => {
    const unknown = await judge(deepHealth({ ai: 'unknown' }));
    assert.equal(unknown.status, 'not_checked');
    assert.match(unknown.reason, /ai unverified/);
    assert.equal((await judge(deepHealth({ ai: 'down' }))).status, 'fail');
    assert.equal((await judge(deepHealth({ db: 'down' }))).status, 'fail');
    assert.equal((await judge(deepHealth())).status, 'pass');
  });

  it('db and queue unknown stay red (only the AI reading is a quiet-day unknown), as platform-status says', async () => {
    assert.equal((await judge(deepHealth({ db: 'unknown' }))).status, 'fail');
    assert.equal((await judge(deepHealth({ queue: 'unknown' }))).status, 'fail');
  });

  it('an optional check down does not redden the case, matching healthy on platform-status', async () => {
    assert.equal((await judge(deepHealth({ mail: 'down' }))).status, 'pass');
  });

  it('for every combination of required readings the case and computePlatformHealth agree', async () => {
    const states = ['ok', 'degraded', 'unknown', 'down'];
    for (const db of states) for (const queue of states) for (const ai of states) {
      const body = deepHealth({ db, queue, ai });
      const health = computePlatformHealth({ verdict: body, backups: { status: 'ok' } });
      const v = await judge(body);
      const expected = health.healthReasons.length > 0 ? 'fail' : health.healthNotes.length > 0 ? 'not_checked' : 'pass';
      assert.equal(v.status, expected, `db=${db} queue=${queue} ai=${ai}`);
    }
  });

  it('a body with no checks is not checked, never a pass', async () => {
    assert.equal((await judge({ status: 'ok', failing: [] })).status, 'not_checked');
    assert.equal((await judge(null)).status, 'not_checked');
  });

  it('a quiet day (ai unknown) no longer pages: no escalation is recorded', async () => {
    const sql = withQueue(makeMockSql(), { queued: 0 });
    let paged = false;
    const summary = await runMedicSweep(healthyDeps(sql, {
      fetchJson: async () => deepHealth({ ai: 'unknown' }),
      deliver: async () => { paged = true; return { ok: true, id: 'x', provider: 'resend' }; },
    }));
    assert.equal(summary.reds, 0);
    assert.equal(summary.notChecked, 1);
    assert.equal(paged, false);
    assert.equal(sql.state.actions.length, 0);
  });
});

describe('red_since reaches the escalation (ADR-028 Stage 1a)', () => {
  it('a case that has been red for a while says so in the page, not "null"', async () => {
    const sql = withQueue(makeMockSql(), { queued: 0 });
    sql.state.board.set('platform:readiness', {
      case_id: 'platform:readiness', status: 'fail', reason: 'old', evidence_json: null,
      checked_at: new Date('2026-10-09T09:00:00Z'), red_since: new Date('2026-10-09T08:00:00Z'),
    });
    const sent = [];
    await runMedicSweep(healthyDeps(sql, {
      fetchJson: async () => deepHealth({ db: 'down' }),
      deliver: async (msg) => { sent.push(msg); return { ok: true, id: 'r1', provider: 'resend' }; },
    }));
    assert.equal(sent.length, 1);
    assert.match(sent[0].text || sent[0].body || JSON.stringify(sent[0]), /4h|since|08:00/);
  });
});
