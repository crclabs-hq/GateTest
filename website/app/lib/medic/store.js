'use strict';
/**
 * Medic persistence — board, runs, actions, controls (Craig 2026-10-04:
 * "gatetest needs its own medic but please follow tallrig is doing …
 * so we are not reinventing the wheel").
 *
 * The ARCHITECTURE follows Tallrig's medic: a self-test board of platform
 * cases, an allowlisted repair registry whose every action is bounded,
 * audited and verified by re-running the case, escalation that counts only
 * with a delivery receipt, and controls as data. The CODE is GateTest-native
 * (Craig 2026-10-04: "no cross contamination between platforms") — nothing
 * here is shared with, copied from, or credentialed against Tallrig.
 *
 * Storage: the existing Neon Postgres (no new service). Serverless rules:
 * no in-memory state; every helper takes the `sql` tagged-template so the
 * caller decides the connection (same DI as scan-queue-store.js, and the
 * same mock-sql test seam as audit-log-store.js).
 *
 * Three-state verdicts everywhere (Doctrine #1): pass | fail | not_checked.
 * A probe that could not run reports not_checked with the reason — never
 * pass, never silence.
 */

/** Verdict states — ONE definition (Doctrine #4). */
const CASE_STATUSES = Object.freeze(['pass', 'fail', 'not_checked']);

/** Action outcomes recorded in medic_actions. */
const ACTION_STATUSES = Object.freeze(['done', 'failed', 'skipped']);

/** Controls keys. autopilot defaults ON — absence of the row means on. */
const CONTROL_AUTOPILOT = 'autopilot';

/**
 * The surgeon rung's own switch (KI #119 rung a). Defaults OFF — absence of
 * the row means off: a rung that spends the AI key and opens pull requests
 * starts disarmed, and only a deliberate `'on'` arms it. The opposite
 * default from autopilot, on purpose: autopilot's actions are a re-probe
 * and an email; this one costs money and writes to the code of record.
 */
const CONTROL_SURGEON = 'surgeon';

/**
 * The fixer rung's own switch (KI #119 rung a part 2). Same default and
 * the same reason as the surgeon's: OFF unless exactly 'on'. Its own row,
 * on purpose — arming the surgeon (Sentry errors → draft PR) does not arm
 * the fixer (red main → draft PR); each spends the key and writes to the
 * code of record, and an operator arms each one deliberately.
 */
const CONTROL_FIXER = 'fixer';

/** The AI-spending rungs' controls, in rung order — the ONE list budget.js reads (Doctrine #4). */
const AI_RUNG_CONTROLS = Object.freeze([CONTROL_SURGEON, CONTROL_FIXER]);

/** Minimum gap between sweeps; the host tick fires more often than this. */
const SWEEP_MIN_INTERVAL_MINUTES = 25;

/** One escalation per case per this window — reds page once, not hourly. */
const ESCALATE_COOLDOWN_HOURS = 24;

async function ensureMedicTables(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS medic_board (
      case_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      evidence_json TEXT,
      checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      red_since TIMESTAMPTZ
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS medic_runs (
      id SERIAL PRIMARY KEY,
      started_at TIMESTAMPTZ NOT NULL,
      finished_at TIMESTAMPTZ,
      cases_total INTEGER NOT NULL DEFAULT 0,
      reds INTEGER NOT NULL DEFAULT 0,
      not_checked INTEGER NOT NULL DEFAULT 0,
      summary_json TEXT
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS medic_actions (
      id SERIAL PRIMARY KEY,
      run_id INTEGER,
      case_id TEXT NOT NULL,
      action_id TEXT NOT NULL,
      status TEXT NOT NULL,
      detail_json TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS medic_controls (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
}

/**
 * Write one case verdict, preserving red_since across consecutive fails so
 * "red since <when>" is a fact, not a guess. A pass or not_checked clears it.
 */
async function recordCaseVerdict(sql, { caseId, status, reason, evidence, now = new Date() }) {
  if (!CASE_STATUSES.includes(status)) {
    throw new Error(`unknown case status: ${status}`);
  }
  const evidenceJson = evidence === undefined ? null : JSON.stringify(evidence);
  await sql`
    INSERT INTO medic_board (case_id, status, reason, evidence_json, checked_at, red_since)
    VALUES (${caseId}, ${status}, ${reason || ''}, ${evidenceJson}, ${now},
            ${status === 'fail' ? now : null})
    ON CONFLICT (case_id) DO UPDATE SET
      status = EXCLUDED.status,
      reason = EXCLUDED.reason,
      evidence_json = EXCLUDED.evidence_json,
      checked_at = EXCLUDED.checked_at,
      red_since = CASE
        WHEN EXCLUDED.status = 'fail'
          THEN COALESCE(medic_board.red_since, EXCLUDED.checked_at)
        ELSE NULL
      END
  `;
}

async function readBoard(sql) {
  const rows = await sql`
    SELECT case_id, status, reason, evidence_json, checked_at, red_since
    FROM medic_board ORDER BY case_id
  `;
  return rows.map((r) => ({
    caseId: r.case_id,
    status: r.status,
    reason: r.reason,
    evidence: safeParse(r.evidence_json),
    checkedAt: r.checked_at,
    redSince: r.red_since,
  }));
}

/** When the previous sweep started, or null on the first ever run. */
async function lastRunStartedAt(sql) {
  await ensureMedicTables(sql);
  const rows = await sql`
    SELECT started_at FROM medic_runs ORDER BY id DESC LIMIT 1
  `;
  return rows.length > 0 ? new Date(rows[0].started_at) : null;
}

async function openRun(sql, { now = new Date() } = {}) {
  const rows = await sql`
    INSERT INTO medic_runs (started_at) VALUES (${now}) RETURNING id
  `;
  return rows[0].id;
}

async function closeRun(sql, { runId, casesTotal, reds, notChecked, summary, now = new Date() }) {
  await sql`
    UPDATE medic_runs
    SET finished_at = ${now}, cases_total = ${casesTotal}, reds = ${reds},
        not_checked = ${notChecked}, summary_json = ${JSON.stringify(summary || null)}
    WHERE id = ${runId}
  `;
}

async function recordAction(sql, { runId, caseId, actionId, status, detail, now = new Date() }) {
  if (!ACTION_STATUSES.includes(status)) {
    throw new Error(`unknown action status: ${status}`);
  }
  await sql`
    INSERT INTO medic_actions (run_id, case_id, action_id, status, detail_json, created_at)
    VALUES (${runId}, ${caseId}, ${actionId}, ${status},
            ${JSON.stringify(detail || null)}, ${now})
  `;
}

/** The last time an action ran for a case (any status) — cooldown input. */
async function lastActionAt(sql, { caseId, actionId }) {
  const rows = await sql`
    SELECT created_at FROM medic_actions
    WHERE case_id = ${caseId} AND action_id = ${actionId} AND status = 'done'
    ORDER BY id DESC LIMIT 1
  `;
  return rows.length > 0 ? new Date(rows[0].created_at) : null;
}

/**
 * Autopilot switch. ON unless the controls row says exactly 'off' — the
 * fail-state of a missing/corrupted row is the Craig-chosen default
 * (automatic repairs), and only a deliberate write turns it off.
 */
async function autopilotEnabled(sql) {
  const rows = await sql`
    SELECT value FROM medic_controls WHERE key = ${CONTROL_AUTOPILOT} LIMIT 1
  `;
  return !(rows.length > 0 && rows[0].value === 'off');
}

/**
 * An AI rung's switch — ONE definition for every control in
 * AI_RUNG_CONTROLS. OFF unless the controls row says exactly 'on' — the
 * fail-state of a missing/corrupted row is disarmed. Arm one with:
 *   INSERT INTO medic_controls (key, value) VALUES ('<control>', 'on')
 *   ON CONFLICT (key) DO UPDATE SET value = 'on'
 * A key outside the list is refused: autopilot has the opposite default
 * and must never be read through this rule.
 */
async function aiRungEnabled(sql, control) {
  if (!AI_RUNG_CONTROLS.includes(control)) {
    throw new Error(`${control} is not an AI rung control (one of ${AI_RUNG_CONTROLS.join(', ')})`);
  }
  const rows = await sql`
    SELECT value FROM medic_controls WHERE key = ${control} LIMIT 1
  `;
  return rows.length > 0 && rows[0].value === 'on';
}

/** Surgeon switch (errors:production → draft PR). */
function surgeonEnabled(sql) {
  return aiRungEnabled(sql, CONTROL_SURGEON);
}

/** Fixer switch (ci:main-red → draft PR). */
function fixerEnabled(sql) {
  return aiRungEnabled(sql, CONTROL_FIXER);
}

function safeParse(text) {
  if (text === null || text === undefined) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

module.exports = {
  CASE_STATUSES,
  ACTION_STATUSES,
  CONTROL_AUTOPILOT,
  CONTROL_SURGEON,
  CONTROL_FIXER,
  AI_RUNG_CONTROLS,
  SWEEP_MIN_INTERVAL_MINUTES,
  ESCALATE_COOLDOWN_HOURS,
  ensureMedicTables,
  recordCaseVerdict,
  readBoard,
  lastRunStartedAt,
  openRun,
  closeRun,
  recordAction,
  lastActionAt,
  autopilotEnabled,
  aiRungEnabled,
  surgeonEnabled,
  fixerEnabled,
};
