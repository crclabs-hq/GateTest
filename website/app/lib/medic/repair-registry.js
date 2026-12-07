'use strict';
/**
 * Medic repair registry — the ALLOWLIST. The medic may only ever choose an
 * action that is written here; anything a case needs beyond the catalogue
 * escalates to a human instead (and the escalation itself is an action with
 * a delivery receipt, because a page that reaches nobody is not a page).
 *
 * Three actions:
 *
 *   rerun-probe  — re-run the failing case once and clear a red that has
 *                  already recovered (flap handling). Bounded: one re-run,
 *                  no writes beyond the board row.
 *   escalate     — ONE email per case per 24h to the support address with
 *                  the case's evidence and what the rungs before it did.
 *                  Counted done only when the provider ACCEPTED the message
 *                  (deliver()'s {ok, id} receipt); a refused send is
 *                  recorded failed, never silently green.
 *   surgeon      — KI #119 rung (a), 2026-10-24: for observed production
 *                  errors (errors:production), diagnose on the platform key
 *                  under the medic's budgets and propose a DRAFT pull
 *                  request through the gate. Bounded by lib/medic/budget.js
 *                  (control `surgeon` off by default, the Meter 3 ceiling,
 *                  the medic's own daily cap, a per-sweep row cap). Never
 *                  merges, never deploys — lib/medic/surgeon.js.
 *   fixer        — KI #119 rung (a) part 2, 2026-10-24: for the merge gate
 *                  red on main (ci:main-red), read the failing run's logs,
 *                  diagnose on the platform key under the SAME budgets
 *                  (its own control `fixer`, off by default; the same daily
 *                  cap; one run per sweep) and propose a DRAFT pull request
 *                  through the gate. Idempotent per run id (heal_log kind
 *                  'ci'). Never merges, never dispatches, never touches
 *                  main — lib/medic/fixer.js.
 *
 * The queue and the customer watchdog already repair their own failure
 * classes (reclaimStuck, heal_history) — inventing medic actions for
 * repairs that exist would be two definitions of one repair (Doctrine #4).
 * New bounded actions join this file only when a real red demonstrates the
 *  missing rung, with a control pair proving the bound.
 *
 * Pure + DI: every action takes (deps, ctx) and returns
 * { status: 'done'|'failed'|'skipped', detail } — never throws. Two optional
 * fields drive the runner's loop: `verdict` (the case re-probed after the
 * action; a pass ends the rung list and records the recovery) and
 * `settled: true` (with `done`: the rung took everything it was allowed to
 * and the remaining red is its own backlog — the later rungs do not run, so
 * a human is paged only when a rung could NOT clear what it took).
 */

const { ESCALATE_COOLDOWN_HOURS, lastActionAt } = require('./store');
const { SUPPORT_EMAIL } = require('../site-url');
const { executeSurgeon } = require('./surgeon');
const { executeFixer } = require('./fixer');
const {
  MEDIC_DB_REPAIR_ACTIONS,
  DEFAULT_MAX_ROWS,
  DEFAULT_COOLDOWN_MS,
  executeBoundedMedicRepair,
} = require('../../../../src/core/medic-db-repairs');

/** The escalation email quotes at most this much of each prior action's detail. */
const PRIOR_ACTION_DETAIL_MAX_CHARS = 2000;

/** Re-run the case's own probe; a pass now means the red was a flap. */
async function executeRerunProbe(deps, ctx) {
  try {
    const second = await ctx.runProbe();
    return {
      status: 'done',
      detail: { secondVerdict: second.status, reason: second.reason },
      verdict: second,
    };
  } catch (err) {
    return {
      status: 'failed',
      detail: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

/** Page a human, once per case per cooldown, with a receipt or an honest failure. */
async function executeEscalate(deps, ctx) {
  try {
    const last = await lastActionAt(deps.sql, { caseId: ctx.caseId, actionId: 'escalate' });
    if (last && deps.now.getTime() - last.getTime() < ESCALATE_COOLDOWN_HOURS * 3600_000) {
      return {
        status: 'skipped',
        detail: { reason: 'cooldown', lastEscalatedAt: last.toISOString() },
      };
    }
    const subject = `[medic] ${ctx.caseId} is red — ${ctx.reason}`;
    // What the rungs before this one did and why they stopped — the
    // surgeon's diagnosis rides here when it could not propose a PR.
    const prior = (Array.isArray(ctx.priorActions) ? ctx.priorActions : []).map(
      (a) => `  - ${a.actionId}: ${a.status} ${JSON.stringify(a.detail ?? null).slice(0, PRIOR_ACTION_DETAIL_MAX_CHARS)}`,
    );
    const lines = [
      `GateTest medic: case ${ctx.caseId} is failing.`,
      `Reason: ${ctx.reason}`,
      ctx.redSince ? `Red since: ${ctx.redSince}` : null,
      `Evidence: ${JSON.stringify(ctx.evidence ?? null)}`,
      prior.length > 0 ? `Actions this sweep before paging:\n${prior.join('\n')}` : null,
      'Board: GET /api/medic/status (admin). Runbook: docs/ops/MEDIC.md.',
    ].filter(Boolean);
    const sent = await deps.deliver(
      { to: SUPPORT_EMAIL, subject, text: lines.join('\n') },
      { env: deps.env },
    );
    if (sent.ok) {
      return { status: 'done', detail: { receipt: sent.id || null, provider: sent.provider } };
    }
    return { status: 'failed', detail: { error: sent.error, provider: sent.provider } };
  } catch (err) {
    return {
      status: 'failed',
      detail: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

/** Rung (b): execute one allow-listed, row-bounded, cooldown-gated DB repair. */
async function executeBoundedDbRepair(dbActionId, registryActionId, deps, ctx = {}) {
  const paramSql = deps && deps.sql && typeof deps.sql.query === 'function'
    ? { query: (text, params) => deps.sql.query(text, params) }
    : null;
  let cooldownState = deps && deps.dbRepairCooldownState;
  if (!cooldownState && deps && typeof deps.sql === 'function' && ctx.caseId) {
    try {
      const last = await lastActionAt(deps.sql, { caseId: ctx.caseId, actionId: registryActionId });
      cooldownState = last ? { [dbActionId]: last } : {};
    } catch {
      return { status: 'failed', detail: { reason: 'cooldown_lookup_failed', dbAction: dbActionId } };
    }
  }
  const res = await executeBoundedMedicRepair({
    action: dbActionId,
    sql: paramSql,
    maxRows: ctx.maxRows === undefined ? DEFAULT_MAX_ROWS : ctx.maxRows,
    dryRun: Boolean(ctx.dryRun),
    staleMs: ctx.staleMs,
    maxAttempts: ctx.maxAttempts,
    cooldownMs: ctx.cooldownMs === undefined ? DEFAULT_COOLDOWN_MS : ctx.cooldownMs,
    cooldownState,
    now: deps && deps.now,
  });
  const baseDetail = { dbAction: dbActionId, affectedRows: res.affectedRows || 0, receipt: res.receipt || null };
  if (res.status === 'repaired') {
    if (res.affectedRows > 0 && typeof ctx.runProbe === 'function') {
      try {
        const verdict = await ctx.runProbe();
        return { status: 'done', detail: { ...baseDetail, secondVerdict: verdict.status }, verdict };
      } catch {
        return { status: 'done', detail: { ...baseDetail, secondVerdict: 'not_checked' } };
      }
    }
    return { status: 'done', detail: baseDetail };
  }
  if (res.status === 'dry_run') return { status: 'done', detail: { ...baseDetail, dryRun: true } };
  if (res.status === 'cooldown_active') {
    return { status: 'skipped', detail: { ...baseDetail, reason: 'cooldown_active', retryAfterMs: res.retryAfterMs } };
  }
  return { status: 'failed', detail: { ...baseDetail, reason: res.reason || 'not_checked' } };
}

function makeDbRepairEntry(registryId, dbActionId) {
  const spec = MEDIC_DB_REPAIR_ACTIONS[dbActionId];
  return Object.freeze({
    id: registryId,
    dbAction: dbActionId,
    title: spec.description,
    execute: (deps, ctx) => executeBoundedDbRepair(dbActionId, registryId, deps, ctx),
  });
}

const REPAIR_ACTIONS = Object.freeze({
  'rerun-probe': Object.freeze({
    id: 'rerun-probe',
    title: 'Re-run the probe once (flap clearance)',
    execute: executeRerunProbe,
  }),
  escalate: Object.freeze({
    id: 'escalate',
    title: 'Email the support address with evidence (24h cooldown, receipted)',
    execute: executeEscalate,
  }),
  surgeon: Object.freeze({
    id: 'surgeon',
    title: 'Diagnose observed production errors under the medic budgets and propose a draft PR (never merges)',
    execute: executeSurgeon,
  }),
  fixer: Object.freeze({
    id: 'fixer',
    title: 'Diagnose the red merge gate on main under the medic budgets and propose a draft PR (never merges)',
    execute: executeFixer,
  }),
  'reclaim-expired-scan-slots': makeDbRepairEntry('reclaim-expired-scan-slots', 'reclaim_expired_scan_slots'),
  'dead-letter-exhausted-scans': makeDbRepairEntry('dead-letter-exhausted-scans', 'dead_letter_exhausted_scans'),
  'prune-expired-admin-sessions': makeDbRepairEntry('prune-expired-admin-sessions', 'prune_expired_admin_sessions'),
});

/**
 * The one decision table: what a failing case gets. Every case class gets
 * the same two rungs — verify the red is real, then page — except:
 *   escalation:path   paging over the broken channel would be theatre: it
 *                     re-verifies only, and the board row is the alarm an
 *                     outside monitor reads.
 *   errors:production the surgeon takes the observed rows first; escalate
 *                     runs only when the surgeon did not reach `done` for
 *                     every row it was allowed to take (skipped by a gate,
 *                     or a row it could not propose), so a human is paged
 *                     exactly when the rung cannot clear the red.
 *   ci:main-red       the fixer takes the red run first, with the same
 *                     rule: escalate runs only when the fixer did not reach
 *                     `done` (a gate refused, the run was already treated,
 *                     or it could not propose), so a red main pages a human
 *                     unless a draft PR was opened this very sweep.
 *   worker:liveness   re-verifies, attempts bounded Rung (b) stale slot
 *                     reclamation (max 50 rows, cooldown-gated), then pages.
 *   queue:drain       re-verifies, attempts bounded Rung (b) dead-lettering
 *                     of exhausted scans (max 50 rows, cooldown-gated), then pages.
 */
function actionsForCase(caseId) {
  if (caseId === 'escalation:path') return ['rerun-probe'];
  if (caseId === 'errors:production') return ['surgeon', 'escalate'];
  if (caseId === 'ci:main-red') return ['fixer', 'escalate'];
  if (caseId === 'worker:liveness') return ['rerun-probe', 'reclaim-expired-scan-slots', 'escalate'];
  if (caseId === 'queue:drain') return ['rerun-probe', 'dead-letter-exhausted-scans', 'escalate'];
  return ['rerun-probe', 'escalate'];
}

module.exports = {
  REPAIR_ACTIONS,
  actionsForCase,
  executeBoundedDbRepair,
};
