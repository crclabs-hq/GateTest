'use strict';
// GT-F.107 — a finished hosted scan writes exactly one scan_history row, and the
// digest reads a cut scan's row as not checked.
const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { runWorkerTick } = require('../website/app/lib/scan-worker');
const { hashRepoUrl, recordCompletedScan } = require('../website/app/lib/scan-history-store');
const { buildTrendFromHistory } = require('../website/app/lib/weekly-digest');
const { BUDGET_SKIP_REASON } = require('../website/app/lib/gate-verdict');
const ledger = require('./helpers/schema-ledger');

// The table is created by the migration runner (ADR-003): the store only asks the ledger.
beforeEach(() => ledger.at(14));
afterEach(() => ledger.reset());

/** Fake sql capturing every statement; INSERT rows are kept for inspection. */
function makeSql({ failInsert = false } = {}) {
  const inserts = [];
  const sql = (strings, ...values) => {
    const text = strings.join('?');
    if (/INSERT INTO scan_history/.test(text)) {
      if (failInsert) return Promise.reject(new Error('db down'));
      inserts.push({ text, values });
      return Promise.resolve([{ id: inserts.length }]);
    }
    return Promise.resolve([]);
  };
  sql.inserts = inserts;
  return sql;
}

function makeQueue({ staleDone = false, doneThrows = false } = {}) {
  const job = { id: 7, event_id: 'e', repository: 'alice/webapp', sha: 'a'.repeat(40),
    ref: 'refs/heads/main', pull_request_number: null, attempts: 1 };
  return {
    reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
    claimNextJob: async () => job,
    markDone: async () => {
      if (doneThrows) throw new Error('markDone blew up');
      return staleDone ? { updated: false, stale: true } : { updated: true, stale: false };
    },
    markFailed: async () => ({ updated: true, stale: false }),
    markNotChecked: async () => ({ updated: true, stale: false }),
  };
}

const cutResult = () => ({
  status: 'complete', totalModules: 3, completedModules: 1, totalIssues: 0, totalFixed: 0, duration: 900,
  modules: [
    { name: 'lint', status: 'passed', checks: 4, issues: 0, duration: 10 },
    { name: 'deps', status: 'skipped', checks: 0, issues: 0, duration: 0, skipped: BUDGET_SKIP_REASON },
    { name: 'sec', status: 'failed', checks: 0, issues: 0, duration: 0, crashed: 'threw: boom' },
  ],
});
const fullResult = () => ({
  status: 'complete', totalModules: 1, completedModules: 1, totalIssues: 2, totalFixed: 0, duration: 500,
  modules: [{ name: 'lint', status: 'passed', checks: 4, issues: 2, duration: 10 }],
});

const run = (sql, queueStore, scanResult) => runWorkerTick({
  sql, queueStore, runScan: async () => scanResult, sendCallback: async () => {},
});

describe('the worker writes scan_history once per finished scan (GT-F.107)', () => {
  test('a completed scan inserts one row keyed by the host-correct repo hash, with skipped and crashed stamps', async () => {
    const sql = makeSql();
    const out = await run(sql, makeQueue(), cutResult());
    assert.equal(out.ok, true);
    assert.equal(sql.inserts.length, 1);
    const [hash, tier, issues, modules, , summary] = sql.inserts[0].values;
    assert.equal(hash, hashRepoUrl('https://gluecron.com/alice/webapp'));
    assert.equal(tier, 'deterministic');
    assert.equal(issues, 0);
    assert.equal(modules, 3);
    const parsed = JSON.parse(summary);
    assert.equal(parsed[1].skipped, BUDGET_SKIP_REASON);
    assert.equal(parsed[2].crashed, 'threw: boom');
    assert.equal(parsed[0].skipped, undefined, 'control: a clean module carries no stamp');
  });

  test('a writer error does not change the scan outcome (and is logged as not checked)', async () => {
    const warns = [];
    const orig = console.warn; console.warn = (...a) => warns.push(a.join(' '));
    try {
      const out = await run(makeSql({ failInsert: true }), makeQueue(), fullResult());
      assert.deepEqual({ ok: out.ok, ran: out.ran }, { ok: true, ran: 7 });
    } finally { console.warn = orig; }
    assert.ok(warns.some((w) => /not checked: history row not written \(db down\)/.test(w)));
    // control: the same scan with a healthy writer has the same outcome
    const ok = await run(makeSql(), makeQueue(), fullResult());
    assert.deepEqual({ ok: ok.ok, ran: ok.ran }, { ok: true, ran: 7 });
  });

  test('schema behind: the scan outcome is unchanged, no row is written, and it is logged as not checked', async () => {
    ledger.at(0);
    const warns = [];
    const orig = console.warn; console.warn = (...a) => warns.push(a.join(' '));
    const sql = makeSql();
    try {
      const out = await run(sql, makeQueue(), fullResult());
      assert.deepEqual({ ok: out.ok, ran: out.ran }, { ok: true, ran: 7 });
    } finally { console.warn = orig; }
    assert.equal(sql.inserts.length, 0);
    assert.ok(warns.some((w) => /not checked: history row not written \(schema not checked: schema at 0, needs 14\)/.test(w)), warns.join('|'));
    const r = await recordCompletedScan({ sql, repoUrl: 'https://x.test/o/r', tier: 't', scanResult: fullResult(), log: { warn() {} } });
    assert.equal(r.recorded, false);
  });

  test('a markDone that threw (job will be reclaimed and re-run) writes no row; a stale run writes none', async () => {
    const orig = console.error; console.error = () => {};
    try {
      const a = makeSql();
      await run(a, makeQueue({ doneThrows: true }), fullResult());
      assert.equal(a.inserts.length, 0);
    } finally { console.error = orig; }
    const b = makeSql();
    const out = await run(b, makeQueue({ staleDone: true }), fullResult());
    assert.equal(out.stale, true);
    assert.equal(b.inserts.length, 0);
    // control: the claim that did land writes exactly one
    const c = makeSql();
    await run(c, makeQueue(), fullResult());
    assert.equal(c.inserts.length, 1);
  });

  test('a failed scan writes no row', async () => {
    const sql = makeSql();
    await run(sql, makeQueue(), { status: 'failed', error: 'clone failed', modules: [] });
    assert.equal(sql.inserts.length, 0);
  });

  test('a result with no module list is reported not recorded, never a bare success', async () => {
    const warns = [];
    const r = await recordCompletedScan({ sql: makeSql(), repoUrl: 'https://x.test/o/r', tier: 't',
      scanResult: { totalIssues: 0, modules: [] }, log: { warn: (m) => warns.push(m) } });
    assert.equal(r.recorded, false);
    assert.equal(warns.length, 1);
  });
});

describe('round trip: the row a cut scan leaves is read by the digest as not checked', () => {
  const rowFrom = (sql) => ({
    scanned_at: new Date().toISOString(),
    total_issues: sql.inserts[0].values[2],
    total_modules: sql.inserts[0].values[3],
    module_summary: JSON.parse(sql.inserts[0].values[5]),
  });

  test('cut scan: grade withheld, said as not checked', async () => {
    const sql = makeSql();
    await run(sql, makeQueue(), cutResult());
    const t = buildTrendFromHistory([rowFrom(sql)]);
    assert.equal(t.lastGrade, null);
    assert.match(t.gradeNote, /Not checked/);
    assert.equal(t.cutScansInWindow, 1);
  });

  test('control: a complete scan is graded', async () => {
    const sql = makeSql();
    await run(sql, makeQueue(), fullResult());
    const t = buildTrendFromHistory([rowFrom(sql)]);
    assert.notEqual(t.lastGrade, null);
    assert.equal(t.gradeNote, null);
  });
});
