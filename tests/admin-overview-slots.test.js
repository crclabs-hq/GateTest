'use strict';
/**
 * GT-3.15 — hosted-scan slot usage on the admin Overview. Three layers, one
 * control pair at each:
 *
 *   1. the server read (lib/admin-overview.ts, run for real against a fake
 *      `sql`): slots held out of the cap N, the oldest heartbeat, deferred
 *      work — from the store's own readSlotUsage, so the cap and the stale
 *      window are the store's;
 *   2. the wording (slotCell in lib/admin-overview-model.ts): a queue at the
 *      cap is "busy", a slot nobody beats is a "dead-worker", a read that did
 *      not happen is "not-checked" — never "0 of N";
 *   3. the Queue cell as rendered (admin/overview/ReadinessPanel.tsx).
 *
 * The same classifier feeds getQueueStats and /api/status
 * (tests/scan-queue-slot-usage.test.js); the SQL runs on a real PostgreSQL
 * (tests/heavy/scan-queue-real-postgres.test.js).
 */

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const { WEB, APP, restore, model, overviewView, NOW, ago, queue, panels } = require('./helpers/admin-overview-harness.js');
const store = require(path.join(APP, 'lib', 'scan-queue-store.js'));

after(restore);

// ── the server read ─────────────────────────────────────────────────────────

const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
const transpile = (file) =>
  ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, resolveJsonModule: true },
    fileName: file,
  }).outputText;

/** admin-overview.ts with only the database stood in; the store, model, env catalogue and actions are real. */
function overview(sql) {
  const file = path.join(APP, 'lib', 'admin-overview.ts');
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const realRequire = m.require.bind(m);
  const mocks = {
    '@/app/lib/db': { getDb: () => sql },
    '@/app/lib/tallrig-push-event-store': { listRecent: () => [] },
    '@/app/lib/marketplace-purchase-store': { summarize: async () => ({ activeInstalls: 0 }) },
  };
  m.require = (id) => {
    if (Object.prototype.hasOwnProperty.call(mocks, id)) return mocks[id];
    if (id.startsWith('@/app/')) {
      const base = path.join(APP, id.slice('@/app/'.length));
      for (const ext of ['.ts', '.js', '']) if (fs.existsSync(base + ext)) return realRequire(base + ext);
    }
    return realRequire(id);
  };
  m._compile(transpile(file), file);
  return m.exports;
}

const iso = (s) => ago(s);
const QUEUE_ROW = {
  last_activity: iso(60), last_delivery: iso(90), waiting: 3, running: 2,
  oldest_waiting_s: 45, oldest_running_s: 50, done_window: 12, dead_window: 0,
};
const SLOTS_ROW = { seeded: 2, live: 2, dead: 0, over_cap_live: 0, oldest_beat_s: 20, due: 3 };

/** Answers the slot statement, the queue aggregate and the rest separately; records every statement with its bound values. */
function fakeSql({ slots = () => [SLOTS_ROW], queueRow = () => [QUEUE_ROW] } = {}) {
  const calls = [];
  const sql = async (strings, ...values) => {
    const text = strings.join('?');
    calls.push({ text, values });
    if (/FROM scan_slots/.test(text)) return slots(text, values);
    if (/FROM scan_queue/.test(text)) return queueRow(text, values);
    if (/FROM scans/.test(text)) return [{ today: 0, this_week: 0, total_scans: 0, completed_scans: 0, billed: '0', avg_score: null, total_customers: 0 }];
    if (/marketplace_purchases/.test(text)) return [{ last: iso(86400) }];
    return [];
  };
  sql.calls = calls;
  sql.unsafe = (raw) => String(raw); // the Neon driver's raw-fragment helper (the stored-score predicate, GT-F.90)
  return sql;
}

const savedCap = process.env.GATETEST_SCAN_CONCURRENCY;
afterEach(() => {
  if (savedCap === undefined) delete process.env.GATETEST_SCAN_CONCURRENCY;
  else process.env.GATETEST_SCAN_CONCURRENCY = savedCap;
});

describe('1. Overview server read — the slot usage is the store\'s own read', () => {
  it('control (at the cap): 2 of 2 held by live workers, the oldest heartbeat, 3 deferred — busy, the worker not stalled', async () => {
    delete process.env.GATETEST_SCAN_CONCURRENCY;
    const facts = await overview(fakeSql()).getOverviewFacts(NOW);
    const q = facts.panels.queue;
    assert.equal(q.state, 'ok');
    assert.equal(q.value.slots.state, 'ok');
    const u = q.value.slots.value;
    assert.deepEqual([u.state, u.cap, u.held, u.live, u.dead_worker_slots], ['at_cap', 2, 2, 2, 0]);
    assert.deepEqual([u.oldest_heartbeat_age_s, u.deferred_at_cap], [20, 3]);
    const cell = model.slotCell(q.value.slots);
    assert.equal(cell.kind, 'busy');
    assert.match(cell.text, /2 of 2 slots held by live workers — at the cap, busy/);
    assert.match(cell.text, /3 due jobs deferred/);
    assert.equal(facts.panels.worker.value.down, null, 'a queue at its cap is not a stalled worker');
  });

  it('control (dead worker): a slot silent past the stale window reads as a dead worker, with its heartbeat age', async () => {
    const sql = fakeSql({ slots: () => [{ ...SLOTS_ROW, live: 1, dead: 1, oldest_beat_s: 240, due: 0 }] });
    const facts = await overview(sql).getOverviewFacts(NOW);
    const cell = model.slotCell(facts.panels.queue.value.slots);
    assert.equal(cell.kind, 'dead-worker');
    assert.match(cell.text, /1 of 2 slots held by a dead worker/);
    assert.match(cell.text, /oldest 240 s ago/);
  });

  it('the cap is the store\'s scanConcurrency() and "dead" is its SLOT_STALE_SECONDS — bound into the statement, not copied', async () => {
    process.env.GATETEST_SCAN_CONCURRENCY = '3';
    const sql = fakeSql({ slots: () => [{ ...SLOTS_ROW, seeded: 3, live: 1, oldest_beat_s: 5 }] });
    const facts = await overview(sql).getOverviewFacts(NOW);
    const slotCall = sql.calls.find((c) => /FROM scan_slots/.test(c.text));
    assert.deepEqual(slotCall.values, [3, store.SLOT_STALE_SECONDS, store.MAX_ATTEMPTS]);
    assert.equal(facts.panels.queue.value.slots.value.cap, 3);
    assert.match(model.slotCell(facts.panels.queue.value.slots).text, /1 of 3 slots held by live workers/);
  });

  it('an unreadable slot read is NOT CHECKED with its reason; the queue counts still read', async () => {
    for (const [label, slots, state, reason] of [
      ['throws', () => { throw new Error('connection reset'); }, 'failed', /scan_slots query failed: connection reset/],
      ['table missing', () => { throw new Error('relation "scan_slots" does not exist'); }, 'cannot-tell', /scan_slots table does not exist/],
      ['malformed', () => [{ ...SLOTS_ROW, seeded: 'x' }], 'failed', /malformed seeded/],
      ['no row', () => [], 'failed', /returned no row/],
      ['connection string', () => { throw new Error('connect ECONNREFUSED postgres://gt:hunter2@10.0.1.1:5432/gt'); }, 'failed', /<url>/], // gluecron:allow-secret
    ]) {
      const facts = await overview(fakeSql({ slots })).getOverviewFacts(NOW);
      assert.equal(facts.panels.queue.state, 'ok', `${label}: the counts are not taken down`);
      assert.equal(facts.panels.queue.value.running, 2, label);
      assert.equal(facts.panels.queue.value.slots.state, state, label);
      const cell = model.slotCell(facts.panels.queue.value.slots);
      assert.equal(cell.kind, 'not-checked', label);
      assert.match(cell.text, /^Slots not checked — /, label);
      assert.match(cell.text, reason, label);
      assert.doesNotMatch(cell.text, /hunter2|\b0 of\b/, `${label}: no zero and no connection string`);
    }
  });

  it('the queue read itself failing is still failed (the slot read does not mask it)', async () => {
    const facts = await overview(fakeSql({ queueRow: () => { throw new Error('boom'); } })).getOverviewFacts(NOW);
    assert.equal(facts.panels.queue.state, 'failed');
  });
});

// ── the wording ─────────────────────────────────────────────────────────────

describe('2. slotCell — at the cap is busy, never a dead worker', () => {
  const read = (cap, over) => model.okRead(store.classifySlotUsage({ cap, seeded: cap, live: 0, dead: 0, over_cap_live: 0, oldest_beat_s: null, due: 0, ...over }));

  it('control pair: live holders at the cap → busy; the same shape with one silent holder → dead-worker', () => {
    assert.equal(model.slotCell(read(2, { live: 2, oldest_beat_s: 30 })).kind, 'busy');
    assert.equal(model.slotCell(read(2, { live: 1, dead: 1, oldest_beat_s: 200 })).kind, 'dead-worker');
  });

  it('a queue at the cap is never worded as a dead worker — whatever the cap, heartbeat or backlog', () => {
    for (let cap = 1; cap <= 6; cap += 1) {
      for (const beat of [0, 1, store.SLOT_STALE_SECONDS - 1]) {
        for (const due of [0, 7]) {
          const cell = model.slotCell(read(cap, { live: cap, oldest_beat_s: beat, due }));
          assert.equal(cell.kind, 'busy', `cap ${cap}, beat ${beat}, due ${due}`);
          assert.doesNotMatch(cell.text, /dead/);
        }
      }
    }
  });

  it('idle and below-cap are plain ok; draining is busy', () => {
    assert.equal(model.slotCell(read(2)).kind, 'ok');
    assert.equal(model.slotCell(read(2, { live: 1, oldest_beat_s: 3 })).kind, 'ok');
    assert.equal(model.slotCell(read(2, { live: 1, over_cap_live: 1, oldest_beat_s: 3 })).kind, 'busy');
  });

  it('a missing, failed, cannot-tell or malformed read is not-checked — never "0 of N"', () => {
    const cases = [
      undefined,
      null,
      model.failedRead('scan_slots query failed: x'),
      model.cannotTellRead('the scan_slots table does not exist', 'Init the database.'),
      { state: 'weird' },
      model.okRead({ checked: true, state: 'at_cap' }), // fields missing
      model.okRead({ ...read(2, { live: 2, oldest_beat_s: 1 }).value, state: 'invented' }),
      model.okRead({ ...read(2, { live: 2, oldest_beat_s: 1 }).value, held: -1 }),
      model.okRead({ ...read(2, { live: 2, oldest_beat_s: 1 }).value, summary: '' }),
    ];
    for (const c of cases) {
      const cell = model.slotCell(c);
      assert.equal(cell.kind, 'not-checked', JSON.stringify(c));
      assert.match(cell.text, /^Slots not checked — /);
      assert.doesNotMatch(cell.text, /\b0 of\b/);
    }
  });
});

// ── the rendered Queue cell ─────────────────────────────────────────────────

describe('3. the Queue cell renders the slot line', () => {
  let React, render, ReadinessPanel;
  before(() => {
    React = require(path.join(WEB, 'node_modules', 'react'));
    ({ renderToStaticMarkup: render } = require(path.join(WEB, 'node_modules', 'react-dom', 'server.node.js')));
    ({ ReadinessPanel } = require(path.join(APP, 'admin', 'overview', 'ReadinessPanel.tsx')));
  });

  function html(slots) {
    const meta = { endpoint: '/api/admin/overview', method: 'GET', status: 200, requestId: 'ov_1', at: NOW };
    const data = { generatedAt: new Date(NOW).toISOString(), windowHours: 24, panels: panels({ queue: model.okRead(queue({ waiting: 3, running: 2, oldestWaitingSeconds: 45, slots })) }), actions: [] };
    const page = overviewView({ current: { state: 'ok', data, meta }, lastOk: null, loadingSince: null, attempts: 0, notOkSince: null });
    return render(React.createElement(ReadinessPanel, { page }));
  }
  const usage = (over) => model.okRead(store.classifySlotUsage({ cap: 2, seeded: 2, live: 0, dead: 0, over_cap_live: 0, oldest_beat_s: null, due: 0, ...over }));

  it('control (at the cap): "2 of 2 slots held by live workers — at the cap, busy", no dead-worker mark', () => {
    const out = html(usage({ live: 2, oldest_beat_s: 20, due: 3 }));
    assert.match(out, /data-slots="busy"/);
    assert.match(out, /Slots: 2 of 2 slots held by live workers — at the cap, busy; oldest heartbeat 20 s ago; 3 due jobs deferred until a slot frees/);
    assert.doesNotMatch(out, /dead worker/);
    assert.match(out, /3 waiting/, 'the counts sit beside it');
  });

  it('control (dead worker): the slot line is marked and says a dead worker holds it', () => {
    const out = html(usage({ live: 1, dead: 1, oldest_beat_s: 240 }));
    assert.match(out, /data-slots="dead-worker"/);
    assert.match(out, /data-mark="high"[^]*1 of 2 slots held by a dead worker/);
  });

  it('an unread stat renders "Slots not checked" with the not-run mark and no number', () => {
    const out = html(model.failedRead('scan_slots query failed: connection reset'));
    assert.match(out, /data-slots="not-checked"/);
    assert.match(out, /data-mark="notrun"[^]*Slots not checked — scan_slots query failed: connection reset/);
    assert.doesNotMatch(out, /\b0 of\b/);
  });
});
