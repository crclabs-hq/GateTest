'use strict';
/**
 * The medic sweep — observe (board) → decide (registry) → act → verify →
 * record. Carried by the watchdog tick (/api/watches/tick), which already
 * runs on the box cron every ~5 minutes, so the medic needs NO new cron
 * entry (KI #41: nothing but the two ticks fires scheduled work). The sweep
 * self-gates to one run per SWEEP_MIN_INTERVAL_MINUTES and the host tick
 * calls it inside try/catch — the medic must never take the watchdog down.
 *
 * Autopilot: ON by default (medic_controls autopilot='off' turns actions
 * off); with autopilot off the BOARD still updates every sweep — observing
 * never stops — and every would-be action is recorded 'skipped' so the
 * operator sees exactly what the medic wanted to do.
 *
 * Budget: phase 1 spends no AI tokens at all — probes are reads, repairs
 * are a re-probe and a receipted email. The surgeon/fixer rungs (folding
 * the existing sentry-heal and CI-fixer under medic budgets) are phase 2
 * and arrive with their own config-not-literal caps.
 */

const store = require('./store');
const { MEDIC_CASES } = require('./cases');
const { REPAIR_ACTIONS, actionsForCase } = require('./repair-registry');

/** A probe gets this long before its verdict is 'not_checked: timed out'. */
const PROBE_TIMEOUT_MS = 4000;

async function timeboxed(promise, ms, onTimeout) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(onTimeout), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function runProbeSafely(medicCase, deps) {
  try {
    const result = await timeboxed(medicCase.probe(deps), PROBE_TIMEOUT_MS, {
      status: 'not_checked',
      reason: `probe timed out after ${PROBE_TIMEOUT_MS}ms`,
      evidence: null,
    });
    if (!result || !store.CASE_STATUSES.includes(result.status)) {
      return { status: 'not_checked', reason: 'probe returned an unrecognised verdict', evidence: null };
    }
    return result;
  } catch (err) {
    return {
      status: 'not_checked',
      reason: 'probe threw',
      evidence: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

/**
 * One sweep. deps: { sql, fetchJson, deliver, env, now, mailTransport }.
 * Returns a summary the host tick can include in its JSON — or
 * { ran: false, reason } when the gate said not yet. Never throws.
 */
async function runMedicSweep(deps) {
  const now = deps.now || new Date();
  const d = { ...deps, now };
  try {
    await store.ensureMedicTables(d.sql);

    const last = await store.lastRunStartedAt(d.sql);
    if (last && now.getTime() - last.getTime() < store.SWEEP_MIN_INTERVAL_MINUTES * 60_000) {
      return { ran: false, reason: 'swept recently', lastRunAt: last.toISOString() };
    }

    const runId = await store.openRun(d.sql, { now });
    const autopilot = await store.autopilotEnabled(d.sql);
    const results = [];
    let reds = 0;
    let notChecked = 0;

    for (const medicCase of MEDIC_CASES) {
      let verdict = await runProbeSafely(medicCase, d);

      const actions = [];
      if (verdict.status === 'fail') {
        for (const actionId of actionsForCase(medicCase.id)) {
          const action = REPAIR_ACTIONS[actionId];
          if (!action) continue;
          if (!autopilot) {
            await store.recordAction(d.sql, {
              runId,
              caseId: medicCase.id,
              actionId,
              status: 'skipped',
              detail: { reason: 'autopilot off' },
              now: new Date(),
            });
            actions.push({ actionId, status: 'skipped' });
            continue;
          }
          const outcome = await action.execute(d, {
            caseId: medicCase.id,
            reason: verdict.reason,
            evidence: verdict.evidence,
            // Escalation fires in the same sweep the red is found, so
            // red-since ≈ now; the board row carries the durable value.
            redSince: null,
            runProbe: () => runProbeSafely(medicCase, d),
          });
          await store.recordAction(d.sql, {
            runId,
            caseId: medicCase.id,
            actionId,
            status: outcome.status,
            detail: outcome.detail,
            now: new Date(),
          });
          actions.push({ actionId, status: outcome.status });
          // Verification is the registry's contract: rerun-probe hands back
          // the second verdict, and a pass means the red was a flap — the
          // board records the recovery and the escalate rung never fires.
          if (outcome.verdict && outcome.verdict.status === 'pass') {
            verdict = outcome.verdict;
            break;
          }
        }
      }

      if (verdict.status === 'fail') reds += 1;
      if (verdict.status === 'not_checked') notChecked += 1;
      await store.recordCaseVerdict(d.sql, {
        caseId: medicCase.id,
        status: verdict.status,
        reason: verdict.reason,
        evidence: verdict.evidence,
        now: new Date(),
      });
      results.push({ caseId: medicCase.id, status: verdict.status, reason: verdict.reason, actions });
    }

    await store.closeRun(d.sql, {
      runId,
      casesTotal: MEDIC_CASES.length,
      reds,
      notChecked,
      summary: { autopilot, results },
      now: new Date(),
    });

    return { ran: true, runId, casesTotal: MEDIC_CASES.length, reds, notChecked, autopilot, results };
  } catch (err) {
    // The medic observes the platform; it must never become its outage.
    return {
      ran: false,
      reason: 'sweep errored',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

module.exports = {
  runMedicSweep,
  PROBE_TIMEOUT_MS,
};
