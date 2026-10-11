'use strict';
/**
 * Medic repair registry — the ALLOWLIST. The medic may only ever choose an
 * action that is written here; anything a case needs beyond the catalogue
 * escalates to a human instead (and the escalation itself is an action with
 * a delivery receipt, because a page that reaches nobody is not a page).
 *
 * Phase 1 ships exactly two actions, deliberately:
 *
 *   rerun-probe  — re-run the failing case once and clear a red that has
 *                  already recovered (flap handling). Bounded: one re-run,
 *                  no writes beyond the board row.
 *   escalate     — ONE email per case per 24h to the support address with
 *                  the case's evidence. Counted done only when the provider
 *                  ACCEPTED the message (deliver()'s {ok, id} receipt);
 *                  a refused send is recorded failed, never silently green.
 *
 * The queue and the customer watchdog already repair their own failure
 * classes (reclaimStuck, heal_history) — inventing medic actions for
 * repairs that exist would be two definitions of one repair (Doctrine #4).
 * New bounded actions join this file only when a real red demonstrates the
 *  missing rung, with a control pair proving the bound.
 *
 * Pure + DI: every action takes (deps, ctx) and returns
 * { status: 'done'|'failed'|'skipped', detail } — never throws.
 */

const { ESCALATE_COOLDOWN_HOURS, lastActionAt } = require('./store');
const { SUPPORT_EMAIL } = require('../site-url');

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
    const lines = [
      `GateTest medic: case ${ctx.caseId} is failing.`,
      `Reason: ${ctx.reason}`,
      ctx.redSince ? `Red since: ${ctx.redSince}` : null,
      `Evidence: ${JSON.stringify(ctx.evidence ?? null)}`,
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
});

/**
 * The one decision table: what a failing case gets. Every case class gets
 * the same two rungs in phase 1 — verify the red is real, then page —
 * except escalation:path, where paging over the broken channel would be
 * theatre: it re-verifies only, and the board row is the alarm an outside
 * monitor reads.
 */
function actionsForCase(caseId) {
  if (caseId === 'escalation:path') return ['rerun-probe'];
  return ['rerun-probe', 'escalate'];
}

module.exports = {
  REPAIR_ACTIONS,
  actionsForCase,
};
