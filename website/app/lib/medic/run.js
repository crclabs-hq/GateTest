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
 * Budget: probes are reads; rerun-probe and escalate spend nothing. The
 * AI-spending rungs are the surgeon (KI #119 rung a part 1, 2026-10-24)
 * and the fixer (rung a part 2, same day), and both run under
 * lib/medic/budget.js: each rung's own control (`surgeon`, `fixer` — off
 * by default), the Meter 3 platform ceiling, the medic's ONE daily cap
 * (GATETEST_MEDIC_DAILY_AI_BUDGET_USD — unset means both rungs are
 * disabled) and a per-sweep cap (rows for the surgeon, one run for the
 * fixer).
 *
 * Every tick also runs ONE slice of the whole-site probes (site-probes.js:
 * the generated inventory of pages, routes and units, covered once per ~30
 * minutes), whether or not the named cases are due, inside the same abort
 * signal. The slice never raises; it reports ran:false with a reason.
 *
 * deps: { sql, fetchJson, deliver, env, now, mailTransport, fetch, gluecron,
 *         signal, siteBase, guardedFetch }
 * — `fetch` and `gluecron` (lib/gluecron-client.ts, built by the host tick)
 * are what the rungs read, spend and propose through; absent, each records
 * why and escalates (and ci:main-red is not_checked).
 */

const store = require('./store');
const healStore = require('../heal/store');
const { MEDIC_CASES } = require('./cases');
const { REPAIR_ACTIONS, actionsForCase } = require('./repair-registry');
const { runSiteSlice } = require('./site-probes');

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

/** The sweep window this instant falls in: one claim per window, whoever gets there first. */
const sweepBucket = (now) => String(Math.floor(now.getTime() / (store.SWEEP_MIN_INTERVAL_MINUTES * 60_000)));

/**
 * One atomic claim of this window (compare-and-set on one controls row), so two
 * processes never both sweep. Returns { claimed: true } or { claimed: false, reason }.
 */
async function claimSweep(d, now) {
  const last = await store.lastRunStartedAt(d.sql);
  if (last && now.getTime() - last.getTime() < store.SWEEP_MIN_INTERVAL_MINUTES * 60_000) {
    return { claimed: false, reason: 'swept recently', lastRunAt: last.toISOString() };
  }
  const bucket = sweepBucket(now);
  const current = await store.readControl(d.sql, store.CONTROL_SWEEP_BUCKET);
  if (current === bucket || !(await store.casControl(d.sql, store.CONTROL_SWEEP_BUCKET, current, bucket, now))) {
    return { claimed: false, reason: 'swept recently' };
  }
  return { claimed: true };
}

/** red_since per case from the board, so an escalation says how long a case has been red. */
async function priorRedSince(sql) {
  try {
    return new Map((await store.readBoard(sql)).map((r) => [r.caseId, r.redSince]));
  } catch {
    return new Map();
  }
}

/** The named cases: observe, decide, act, verify, record. Returns the sweep summary. */
async function sweepCases(d) {
  await store.ensureMedicTables(d.sql);
  const healSchema = await healStore.ensureHealLogTable(d.sql);
  const claim = await claimSweep(d, d.now);
  if (!claim.claimed) return { ran: false, reason: claim.reason, lastRunAt: claim.lastRunAt };

  const runId = await store.openRun(d.sql, { now: d.now });
  const autopilot = await store.autopilotEnabled(d.sql);
  const redSince = await priorRedSince(d.sql);
  const results = [];
  let reds = 0;
  let notChecked = 0;

  for (const medicCase of MEDIC_CASES) {
    if (d.signal && d.signal.aborted) {
      results.push({ caseId: medicCase.id, status: 'not_checked', reason: 'tick budget spent before this case ran', actions: [] });
      notChecked += 1;
      continue;
    }
    let verdict = await runProbeSafely(medicCase, d);

    const actions = [];
    if (verdict.status === 'fail') {
      // Each rung sees what the rungs before it did (the escalation
      // email carries the surgeon's diagnosis when it could not propose).
      const priorActions = [];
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
          runId,
          reason: verdict.reason,
          evidence: verdict.evidence,
          // The board's durable value; a red found this sweep is red since now.
          redSince: redSince.get(medicCase.id) || d.now,
          runProbe: () => runProbeSafely(medicCase, d),
          priorActions: priorActions.slice(),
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
        priorActions.push({ actionId, status: outcome.status, detail: outcome.detail });
        // Verification is the registry's contract: an action hands back
        // the re-probed verdict, and a pass means the red is cleared (a
        // flap, or every observed row proposed) — the board records the
        // recovery and the escalate rung never fires. A rung that took
        // everything it was allowed to and still sees red (`settled`)
        // keeps the red for its own next sweep rather than paging. A
        // re-probe that could not run (not_checked) never overwrites the
        // measured red.
        if (outcome.verdict && (outcome.verdict.status === 'pass' || outcome.verdict.status === 'fail')) {
          verdict = outcome.verdict;
        }
        if (verdict.status === 'pass') break;
        if (outcome.status === 'done' && outcome.settled === true) break;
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

  return { ran: true, runId, casesTotal: MEDIC_CASES.length, reds, notChecked, autopilot, healLog: healSchema, results };
}

/**
 * One tick's medic work: the named cases when due, then one site slice.
 * deps: { sql, fetchJson, deliver, env, now, mailTransport, ... }. Returns a
 * summary the host tick can include in its JSON, `siteProbes` included. Never
 * throws.
 */
async function runMedicSweep(deps) {
  const now = deps.now || new Date();
  const d = { ...deps, now, sweepStartedMs: (deps.clock || Date.now)() };
  let summary;
  try {
    summary = await sweepCases(d);
  } catch (err) {
    // The medic observes the platform; it must never become its outage.
    summary = { ran: false, reason: 'sweep errored', error: err instanceof Error ? err.message : String(err) };
  }
  return { ...summary, siteProbes: await runSiteSlice(d) };
}

module.exports = {
  runMedicSweep,
  PROBE_TIMEOUT_MS,
};
