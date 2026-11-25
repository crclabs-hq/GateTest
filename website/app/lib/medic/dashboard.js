'use strict';

/**
 * The read model behind the admin medic page — the medic board with each case's last
 * action, its delivery receipt and ages. SELECT only (the board itself is
 * store.readBoard, the one definition of that read; Doctrine #4): this file
 * never creates a table, never writes, and offers no repair.
 *
 * Three-state (Doctrine #1): `ok` (rows), `empty` (the board has no rows yet:
 * the medic has not swept) and `not_checked` (the database could not be read,
 * with the reason). An unreadable board is NEVER an empty green one.
 */

const { readBoard, readSiteBoard, readControl, CONTROL_SITE_LAST } = require('./store');
const inventory = require('./inventory');

async function readLastActions(sql) {
  const rows = await sql`
    SELECT DISTINCT ON (case_id) case_id, action_id, status, detail_json, created_at
    FROM medic_actions ORDER BY case_id, id DESC
  `;
  const byCase = new Map();
  for (const r of rows) {
    let detail = null;
    try { detail = r.detail_json == null ? null : JSON.parse(r.detail_json); } catch { detail = null; }
    byCase.set(r.case_id, {
      actionId: r.action_id,
      status: r.status,
      at: r.created_at ? new Date(r.created_at) : null,
      receipt: detail && typeof detail.receipt === 'string' && detail.receipt ? detail.receipt : null,
    });
  }
  return byCase;
}

const ageMs = (t, now) => (t ? Math.max(0, now.getTime() - new Date(t).getTime()) : null);

/** { state: 'ok'|'empty'|'not_checked', rows, reason?, generatedAt }. */
async function medicBoardView(sql, { now = new Date() } = {}) {
  if (!sql) return { state: 'not_checked', reason: 'no database connection configured', rows: [], generatedAt: now.toISOString() };
  try {
    const [board, actions] = await Promise.all([readBoard(sql), readLastActions(sql)]);
    const rows = board.map((b) => {
      const last = actions.get(b.caseId) || null;
      return {
        caseId: b.caseId,
        status: b.status,
        reason: b.reason || null,
        checkedAt: b.checkedAt ? new Date(b.checkedAt).toISOString() : null,
        checkedAgeMs: ageMs(b.checkedAt, now),
        redSince: b.redSince ? new Date(b.redSince).toISOString() : null,
        redAgeMs: ageMs(b.redSince, now),
        lastAction: last && {
          actionId: last.actionId,
          status: last.status,
          at: last.at ? last.at.toISOString() : null,
          ageMs: ageMs(last.at, now),
          receipt: last.receipt,
        },
      };
    });
    return { state: rows.length === 0 ? 'empty' : 'ok', rows, generatedAt: now.toISOString() };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { state: 'not_checked', reason: `the medic board could not be read: ${reason}`, rows: [], generatedAt: now.toISOString() };
  }
}

/**
 * The whole-site coverage (ADR-028): how many of the inventory's pages, routes and
 * units hold a fresh verdict, how many are not checked and why, and what the last
 * slice did (including a back-off). Three-state like the board: `ok`, or
 * `not_checked` with the reason when the rows could not be read.
 */
async function siteCoverageView(sql, { now = new Date(), inv = inventory.loadInventory() } = {}) {
  try {
    const [rows, lastRaw] = await Promise.all([readSiteBoard(sql), readControl(sql, CONTROL_SITE_LAST)]);
    let lastSlice = null;
    try { lastSlice = lastRaw ? JSON.parse(lastRaw) : null; } catch { lastSlice = null; }
    return { state: 'ok', ...inventory.coverage(inv, rows, now), lastSlice };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { state: 'not_checked', reason: `the site coverage could not be read: ${reason}` };
  }
}

/** "5m", "3h 10m", "2d 4h" — a compact age; null is "never". */
function formatAge(ms) {
  if (ms == null) return 'never';
  const m = Math.floor(ms / 60000);
  if (m < 1) return '<1m';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

module.exports = { medicBoardView, siteCoverageView, formatAge };
