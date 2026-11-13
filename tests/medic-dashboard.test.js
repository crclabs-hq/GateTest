'use strict';
/**
 * GT-F.20: /admin/medic — the medic board page, read-only and admin-only.
 *
 * The read model (website/app/lib/medic/dashboard.js) runs for real against a
 * tagged-template stand-in; the page is pinned by source contract (the
 * gate is awaited and returns before any database is opened; no write, no
 * form, no action). Control pair: a board with rows renders them; a
 * database that throws is `not_checked`, never an empty board.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { medicBoardView, formatAge } = require('../website/app/lib/medic/dashboard');

const ROOT = path.join(__dirname, '..');
const PAGE = fs.readFileSync(path.join(ROOT, 'website', 'app', 'admin', 'medic', 'page.tsx'), 'utf8');
const LIB = fs.readFileSync(path.join(ROOT, 'website', 'app', 'lib', 'medic', 'dashboard.js'), 'utf8');
const NOW = new Date('2026-10-31T12:00:00Z');

function fakeSql({ board = [], actions = [], fail = null } = {}) {
  const seen = [];
  const sql = async (strings) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    seen.push(text);
    if (fail) throw new Error(fail);
    if (/FROM medic_board/.test(text)) return board;
    if (/FROM medic_actions/.test(text)) return actions;
    throw new Error(`unexpected statement: ${text}`);
  };
  sql.seen = seen;
  return sql;
}

describe('medic board read model', () => {
  it('renders each entry with state, last action, receipt and age', async () => {
    const sql = fakeSql({
      board: [
        { case_id: 'queue:drain', status: 'fail', reason: 'waited 20m', evidence_json: '{}', checked_at: '2026-10-31T11:55:00Z', red_since: '2026-10-31T10:00:00Z' },
        { case_id: 'platform:readiness', status: 'pass', reason: 'ok', evidence_json: null, checked_at: '2026-10-31T11:55:00Z', red_since: null },
      ],
      actions: [
        { case_id: 'queue:drain', action_id: 'escalate', status: 'done', detail_json: '{"receipt":"msg_123"}', created_at: '2026-10-31T11:30:00Z' },
      ],
    });
    const view = await medicBoardView(sql, { now: NOW });
    assert.equal(view.state, 'ok');
    const red = view.rows.find((r) => r.caseId === 'queue:drain');
    assert.equal(red.status, 'fail');
    assert.equal(red.lastAction.actionId, 'escalate');
    assert.equal(red.lastAction.receipt, 'msg_123');
    assert.equal(red.lastAction.ageMs, 30 * 60000);
    assert.equal(red.redAgeMs, 2 * 3600000);
    assert.equal(red.checkedAgeMs, 5 * 60000);
    const green = view.rows.find((r) => r.caseId === 'platform:readiness');
    assert.equal(green.lastAction, null);
    assert.equal(green.redAgeMs, null);
  });

  it('is read-only: only SELECT statements are issued', async () => {
    const sql = fakeSql({ board: [{ case_id: 'a', status: 'pass', checked_at: NOW }] });
    await medicBoardView(sql, { now: NOW });
    assert.ok(sql.seen.length >= 2);
    for (const t of sql.seen) assert.match(t, /^SELECT /);
    assert.doesNotMatch(LIB, /INSERT|UPDATE|DELETE|CREATE TABLE|ensureMedicTables/i);
  });

  it('an empty board says empty, not ok', async () => {
    assert.equal((await medicBoardView(fakeSql(), { now: NOW })).state, 'empty');
  });

  it('a database error is not_checked with the reason, never an empty board', async () => {
    const view = await medicBoardView(fakeSql({ fail: 'connection refused' }), { now: NOW });
    assert.equal(view.state, 'not_checked');
    assert.match(view.reason, /connection refused/);
    assert.deepEqual(view.rows, []);
  });

  it('no database connection is not_checked', async () => {
    assert.equal((await medicBoardView(null, { now: NOW })).state, 'not_checked');
  });

  it('formats ages', () => {
    assert.equal(formatAge(null), 'never');
    assert.equal(formatAge(30000), '<1m');
    assert.equal(formatAge(5 * 60000), '5m');
    assert.equal(formatAge(190 * 60000), '3h 10m');
    assert.equal(formatAge(52 * 3600000), '2d 4h');
  });
});

describe('/admin/medic page contract', () => {
  it('the async admin gate is awaited and returns before the database is opened', () => {
    const gate = PAGE.indexOf('await getAdminLoginFromCookiesAsync(');
    const refuse = PAGE.indexOf('if (!adminLogin)');
    const open = PAGE.indexOf('medicBoardView(openDb())');
    assert.ok(gate > 0, 'page must await getAdminLoginFromCookiesAsync');
    assert.ok(refuse > gate && open > refuse, 'gate, then refusal, then the database');
    const refusal = PAGE.slice(refuse, open);
    assert.match(refusal, /Not signed in as admin/);
    assert.match(refusal, /return \(/);
    assert.doesNotMatch(refusal, /getDb|openDb|medicBoardView/);
  });

  it('handles every state and offers no action', () => {
    for (const s of ['not_checked', 'empty', 'ok']) assert.match(PAGE, new RegExp(`view\\.state === "${s}"`));
    assert.match(PAGE, /Not checked:/);
    assert.doesNotMatch(PAGE, /<form|<button|method=|fetch\(|onClick|"use client"/);
    assert.match(PAGE, /robots: \{ index: false/);
  });

  it('is not linked from any public page', () => {
    const pub = path.join(ROOT, 'website', 'app');
    const hits = [];
    (function walk(d) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { if (!['node_modules', '.next', 'admin'].includes(e.name)) walk(p); }
        else if (/\.(tsx|ts|js)$/.test(e.name) && fs.readFileSync(p, 'utf8').includes('/admin/medic')) hits.push(path.relative(pub, p));
      }
    })(pub);
    assert.deepEqual(hits, []);
  });
});
