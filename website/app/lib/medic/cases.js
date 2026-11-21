'use strict';
/**
 * Medic case registry — the platform self-test board's probes.
 *
 * Each case watches a GATETEST-OWN surface (the queue, the readiness route,
 * the medic's own liveness, the escalation path, the production-error
 * intake) — never a customer target;
 * customer targets already have the watchdog (/api/watches/tick). Every
 * probe answers three-state (pass | fail | not_checked) with the reason and
 * machine evidence, is time-boxed by the runner, and never throws: a probe
 * that cannot run reports not_checked, because "could not look" must never
 * read as "looked and found nothing" (Doctrine #1).
 *
 * Pure + DI: deps = { sql, fetchJson(url), now, env, gluecron }. No
 * module-scope state (serverless rules).
 */

const { runsFromAnswer, latestCompletedRun, classifyRun } = require('../heal/ci-run');
const { computePlatformHealth } = require('../platform-health');

/** Oldest queued row may wait this long before the queue counts as stuck. */
const QUEUE_STUCK_MINUTES = 15;

/**
 * The merge gate's workflow FILE on Gluecron (its load-bearing `name:` is
 * GLUECRON_MERGE_GATE in scripts/ops/required-checks.js; tests/
 * medic-fixer.test.js pins this file to that workflow). The branch the
 * gate protects, and how many runs the ci:main-red probe reads to find the
 * latest completed one (a queued or running newest run must not hide it).
 */
const MERGE_GATE_WORKFLOW_FILE = 'ci.yml';
const MERGE_GATE_BRANCH = 'main';
const MERGE_GATE_RUNS_PAGE = 20;

/** The medic itself must have swept within this window (3× the cadence). */
const HEARTBEAT_STALE_MINUTES = 90;

/**
 * Every timed wait a healthy secrets apply may spend between platform.env's
 * rendered_at and the old process leaving service (the proxy switch
 * verified). Each term lives in a deploy script; the medic cannot read
 * those at runtime, so tests/helpers/deploy-apply-waits.js reads every one
 * from the scripts — and inventories every curl / sleep / flock before the
 * switch — and tests/medic-secrets-apply-chain.test.js fails if any term
 * here drifts or a new wait appears that this object does not name.
 *
 * Review of #6528 (2026-10-16): the bound counted flock -w and the health
 * timeout only (1920 s), so an apply 1921 s old paged "restart overdue"
 * while a healthy restart was still on its way.
 */
const SECRETS_APPLY_WORST_CASE = Object.freeze({
  lockWaitSeconds: 1800, //              secrets-apply.sh `flock -w`
  activeCommitCurlSeconds: 5, //         secrets-apply.sh active-commit curl -m
  prevCommitCurlSeconds: 5, //           blue-green-restart.sh PREV_BODY curl -m
  healthTimeoutSeconds: 120, //          blue-green-restart.sh HEALTH_TIMEOUT_S default
  healthCurlSeconds: 5, //               health-loop curl -m
  healthIntervalSeconds: 2, //           HEALTH_INTERVAL_S default
  routeCheckCount: 2, //                 words in the ROUTE_CHECKS default
  routeCurlSeconds: 15, //               route-check curl -m, once per route
  switchVerifyAttempts: 30, //           switch-proxy.sh ATTEMPTS default
  switchVerifyCurlSeconds: 3, //         switch-proxy.sh verify curl -m
  switchVerifyIntervalSeconds: 0.5, //   switch-proxy.sh INTERVAL_S default
});

/**
 * The sum, one definition. The health deadline is checked (in whole
 * seconds) before each curl, so the loop may overrun it by one curl and
 * one poll interval; the proxy verify loop may run every attempt before
 * the new instance answers through the front door.
 */
function secretsApplyBoundSeconds(w) {
  return (
    w.lockWaitSeconds +
    w.activeCommitCurlSeconds +
    w.prevCommitCurlSeconds +
    w.healthTimeoutSeconds +
    w.healthCurlSeconds +
    w.healthIntervalSeconds +
    w.routeCheckCount * w.routeCurlSeconds +
    w.switchVerifyAttempts * (w.switchVerifyCurlSeconds + w.switchVerifyIntervalSeconds)
  );
}

const SECRETS_APPLY_BOUND_SECONDS = Math.ceil(secretsApplyBoundSeconds(SECRETS_APPLY_WORST_CASE));

function verdict(status, reason, evidence) {
  return { status, reason, evidence: evidence === undefined ? null : evidence };
}

/**
 * platform:readiness — the deep health route's own readings (db/queue/ai
 * required; mail/runtime optional — health-composite.js is the one definition
 * and this case deliberately consumes it over HTTP exactly as an outside
 * monitor would, so a broken route IS a broken case).
 *
 * The verdict is judged by computePlatformHealth, the same function behind
 * `healthy` on /api/platform-status, so the two agree on what `unknown` means
 * (ADR-028 Stage 1a; the case was red on every quiet day for 42 days because
 * it failed on `ai: unknown`). An unknown AI reading is "not checked": never a
 * failure, never a pass. Backups are platform-status's own reading, not deep
 * health's, so only the `deep_*` reasons are used here.
 */
async function probeReadiness(deps) {
  let body;
  try {
    body = await deps.fetchJson('/api/health/deep');
  } catch (err) {
    return verdict('fail', 'deep health route unreachable', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (!body || typeof body.status !== 'string' || !body.checks || typeof body.checks !== 'object') {
    return verdict('not_checked', 'deep health answered an unrecognised shape', { body: null });
  }
  const health = computePlatformHealth({ verdict: body, backups: { status: 'ok' } });
  const failing = health.healthReasons.filter((r) => r.startsWith('deep_'));
  if (failing.length > 0) return verdict('fail', `readiness ${body.status}`, { failing: Array.isArray(body.failing) ? body.failing : failing });
  if (health.healthNotes.includes('ai_unverified')) {
    return verdict('not_checked', 'required checks ok; ai unverified (no AI call recorded in the window)', { notes: health.healthNotes });
  }
  return verdict('pass', 'all required checks ok');
}

/** queue:drain — queued work must not sit beyond the worker's cadence. */
async function probeQueueDrain(deps) {
  let rows;
  try {
    rows = await deps.sql`
      SELECT EXTRACT(EPOCH FROM (NOW() - MIN(created_at)))::int AS oldest_seconds,
             COUNT(*)::int AS queued,
             (SELECT EXTRACT(EPOCH FROM (NOW() - MAX(GREATEST(started_at, completed_at))))::int
                FROM scan_queue WHERE started_at IS NOT NULL) AS last_activity_seconds
      FROM scan_queue WHERE status = 'queued'
    `;
  } catch (err) {
    return verdict('not_checked', 'could not read scan_queue', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const queued = rows.length > 0 ? rows[0].queued || 0 : 0;
  const oldestSeconds = rows.length > 0 ? rows[0].oldest_seconds : null;
  if (queued === 0) return verdict('pass', 'queue empty');
  if (oldestSeconds !== null && oldestSeconds > QUEUE_STUCK_MINUTES * 60) {
    // An old oldest-row with a worker active inside the ceiling is a backlog
    // being drained, not a stall. Unknown activity fails closed (stall).
    const last = rows[0].last_activity_seconds;
    if (typeof last === 'number' && last >= 0 && last <= QUEUE_STUCK_MINUTES * 60) {
      return verdict('pass', `backlog: ${queued} queued, oldest ${Math.round(oldestSeconds / 60)} min; worker draining (last activity ${last}s ago)`, {
        queued,
        oldestSeconds,
        lastActivitySeconds: last,
      });
    }
    return verdict('fail', `oldest queued row waiting ${Math.round(oldestSeconds / 60)} min`, {
      queued,
      oldestSeconds,
    });
  }
  return verdict('pass', `${queued} queued, oldest ${oldestSeconds ?? 0}s`, { queued, oldestSeconds });
}

/**
 * worker:liveness — when queued work exists, SOMETHING must have claimed or
 * finished a row recently; the worker tick leaving queued rows untouched is
 * the silent-cron outage class. An empty queue proves nothing either way,
 * so it reads pass with the idle reason (the drain case above covers decay).
 */
async function probeWorkerLiveness(deps) {
  let rows;
  try {
    rows = await deps.sql`
      SELECT
        (SELECT COUNT(*)::int FROM scan_queue WHERE status = 'queued') AS queued,
        (SELECT EXTRACT(EPOCH FROM (NOW() - MAX(started_at)))::int
           FROM scan_queue WHERE started_at IS NOT NULL) AS last_claim_seconds
    `;
  } catch (err) {
    return verdict('not_checked', 'could not read scan_queue', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const queued = rows.length > 0 ? rows[0].queued || 0 : 0;
  const lastClaimSeconds = rows.length > 0 ? rows[0].last_claim_seconds : null;
  if (queued === 0) return verdict('pass', 'idle — no queued work to prove the worker with');
  if (lastClaimSeconds === null || lastClaimSeconds > QUEUE_STUCK_MINUTES * 60) {
    return verdict('fail', 'queued work exists but nothing has claimed a row recently', {
      queued,
      lastClaimSeconds,
    });
  }
  return verdict('pass', `worker active ${lastClaimSeconds}s ago with ${queued} queued`, {
    queued,
    lastClaimSeconds,
  });
}

/**
 * medic:heartbeat — the previous sweep's age. The first run passes by
 * construction; afterwards a gap over HEARTBEAT_STALE_MINUTES means the
 * host tick stopped carrying the medic (or stopped firing at all). This is
 * the row an OUTSIDE monitor should read via /api/medic/status: when cron
 * dies, nothing inside the box can page, and the exported fact is the fix.
 */
async function probeHeartbeat(deps) {
  let last;
  try {
    const rows = await deps.sql`
      SELECT started_at FROM medic_runs ORDER BY id DESC LIMIT 1 OFFSET 1
    `;
    last = rows.length > 0 ? new Date(rows[0].started_at) : null;
  } catch (err) {
    return verdict('not_checked', 'could not read medic_runs', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (!last) return verdict('pass', 'first recorded sweep');
  const ageMinutes = Math.round((deps.now.getTime() - last.getTime()) / 60000);
  if (ageMinutes > HEARTBEAT_STALE_MINUTES) {
    return verdict('fail', `previous sweep ${ageMinutes} min ago`, { ageMinutes });
  }
  return verdict('pass', `previous sweep ${ageMinutes} min ago`, { ageMinutes });
}

/**
 * escalation:path — a red that can page nobody is itself a red (the
 * Tallrig principle, re-earned here natively): the mail transport must be
 * configured, because mail is phase 1's only escalation channel.
 */
async function probeEscalationPath(deps) {
  try {
    const { mailConfigured, mailProvider } = deps.mailTransport;
    if (mailConfigured(deps.env)) {
      return verdict('pass', `escalation channel configured (${mailProvider(deps.env)})`);
    }
    return verdict('fail', 'no escalation channel — mail transport unconfigured', {
      provider: mailProvider(deps.env),
    });
  } catch (err) {
    return verdict('not_checked', 'could not read mail transport config', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * secrets:apply-chain — the admin secrets panel's whole delivery chain.
 *
 * Earned 2026-10-10: the panel's CODE half shipped complete and tested
 * while its BOX half (install-secrets.sh + the master key — the two owner
 * steps in docs/ops/secrets-panel.md) sat unrun for ten days, and nothing
 * paged. To the owner that reads as "not fully built". This case makes
 * that state impossible to hide: half-wired = red = page. Names only,
 * never a value — the keyring loader's own errors are name-only by
 * design (crypto.js decodeKey).
 *
 * Chain, in install order:
 *   1. master key loadable (GATETEST_SECRETS_MASTER_KEY, owner step 2)
 *   2. unit-env directory present (install-secrets.sh, owner step 1)
 *   3. stored rows, if any, actually rendered to platform.env
 *   4. platform.env IN SYNC with the store (panel.js applyStateOf — the
 *      same answer the panel's listing gives; drifting key names only)
 *   5. every stored value is the one the running process holds
 *      (shadow.js detectShadow `live`) — the medic sweep runs inside the
 *      web process (/api/watches/tick), so deps.env IS that process's env
 *
 * Earned 2026-10-15 (gcom/main 24570bcf): links 4 and 5 were missing, and
 * 3 stored rows over a platform.env holding count=0 read `pass "chain live
 * — 3 stored, platform.env rendered"`. Existence is not delivery.
 *
 * Link 5 is dated, not guessed: a process missing a stored value is only a
 * definite red when it started AFTER platform.env's rendered_at (its unit
 * does not load the file) or when the apply is older than
 * SECRETS_APPLY_BOUND_SECONDS (the restart is overdue). A process older
 * than an apply still inside that bound is a restart still pending —
 * not_checked, so a self-healing window never spends the page. Clock and
 * uptime are injectable: deps.now (Date) and deps.uptime() (seconds,
 * default process.uptime).
 */
async function probeSecretsApplyChain(deps) {
  const fsImpl = deps.fs || require('node:fs');
  const secretsCrypto = deps.secretsCrypto || require('../secrets/crypto');
  const secretsMaterialize = deps.secretsMaterialize || require('../secrets/materialize');
  const { applyStateOf } = require('../secrets/panel');
  const { detectShadow } = require('../secrets/shadow');

  try {
    secretsCrypto.loadKeyring(deps.env);
  } catch (err) {
    return verdict(
      'fail',
      'master key not usable — owner step 2 of docs/ops/secrets-panel.md (GATETEST_SECRETS_MASTER_KEY)',
      { error: (err instanceof Error ? err.message : String(err)).slice(0, 160) },
    );
  }

  const envPath = secretsMaterialize.unitEnvPath(deps.env);
  const envDir = envPath.slice(0, envPath.lastIndexOf('/'));
  let dirExists;
  let fileExists;
  try {
    dirExists = fsImpl.existsSync(envDir);
    fileExists = fsImpl.existsSync(envPath);
  } catch (err) {
    return verdict('not_checked', 'could not read the unit-env path', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (!dirExists) {
    return verdict(
      'fail',
      'install-secrets.sh has never been run on this box — owner step 1 of docs/ops/secrets-panel.md',
      { missingDir: envDir },
    );
  }

  let raw = [];
  try {
    raw = await deps.sql`SELECT name, fingerprint FROM platform_secrets ORDER BY name`;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // The table is created lazily on the panel's first use; absent table =
    // nothing stored, which is a healthy idle chain, not an outage.
    if (!/platform_secrets|does not exist|42P01/i.test(message)) {
      return verdict('not_checked', 'could not read stored secrets', {
        error: message.slice(0, 160),
      });
    }
  }
  const rows = storedFingerprintRows(raw);
  if (!rows) {
    return verdict('not_checked', 'platform_secrets answered an unrecognised row shape', {
      rows: Array.isArray(raw) ? raw.length : null,
    });
  }
  const stored = rows.length;
  if (!fileExists) {
    if (stored > 0) {
      return verdict('fail', 'stored secrets have never been rendered to platform.env', { stored, envPath });
    }
    return verdict('pass', 'chain installed — nothing stored yet', { stored });
  }

  const sync = applyStateOf(rows, envPath, fsImpl);
  if (!sync.applied) return syncVerdict(sync, stored, envPath);

  const notRunning = rows
    .filter((r) => !detectShadow({ name: r.name, storedFingerprint: r.fingerprint, runtimeEnv: deps.env || {}, appEnv: null }).live)
    .map((r) => r.name);
  if (notRunning.length > 0) return notRunningVerdict(deps, notRunning, stored, sync.lastAppliedAt);
  return verdict(
    'pass',
    stored > 0
      ? `chain live — ${stored} stored, platform.env in sync, all running`
      : 'chain installed — nothing stored yet',
    { stored, lastAppliedAt: sync.lastAppliedAt },
  );
}

/**
 * Stored values the running process does not hold: dated against the apply.
 * (a) process started after rendered_at → fail, the unit does not load
 *     platform.env; (b) process older than an apply still inside the bound →
 *     not_checked, restart pending; (c) apply older than the bound → fail,
 *     restart overdue. No usable rendered_at or uptime → not_checked: the
 *     window cannot be dated, so it is neither a pass nor a page.
 */
function notRunningVerdict(deps, notRunning, stored, lastAppliedAt) {
  const names = `${notRunning.length} of ${stored} (${notRunning.join(', ')})`;
  const nowMs = deps.now instanceof Date ? deps.now.getTime() : Date.now();
  let uptimeSeconds;
  try {
    uptimeSeconds = typeof deps.uptime === 'function' ? deps.uptime() : process.uptime();
  } catch {
    uptimeSeconds = NaN;
  }
  const renderedMs = typeof lastAppliedAt === 'string' ? Date.parse(lastAppliedAt) : NaN;
  const evidence = { stored, notRunning, lastAppliedAt, applyBoundSeconds: SECRETS_APPLY_BOUND_SECONDS };
  if (!Number.isFinite(renderedMs) || !Number.isFinite(uptimeSeconds) || uptimeSeconds < 0) {
    return verdict(
      'not_checked',
      `stored but not in the running process — ${names}; cannot tell whether a restart is pending (${
        Number.isFinite(renderedMs) ? 'process uptime unreadable' : 'platform.env has no rendered_at header'
      })`,
      evidence,
    );
  }
  const startedMs = nowMs - uptimeSeconds * 1000;
  const processStartedAt = new Date(startedMs).toISOString();
  const applyAgeSeconds = Math.round((nowMs - renderedMs) / 1000);
  const dated = { ...evidence, processStartedAt, applyAgeSeconds };
  if (startedMs > renderedMs) {
    return verdict(
      'fail',
      `stored but not in the running process — ${names}; the process started after the apply at ${lastAppliedAt}, so its unit does not load platform.env`,
      dated,
    );
  }
  if (applyAgeSeconds <= SECRETS_APPLY_BOUND_SECONDS) {
    return verdict(
      'not_checked',
      `stored but not in the running process — ${names}; restart pending since ${lastAppliedAt} (a healthy apply may take up to ${SECRETS_APPLY_BOUND_SECONDS}s)`,
      dated,
    );
  }
  return verdict(
    'fail',
    `stored but not in the running process — ${names}; restart overdue — platform.env was applied at ${lastAppliedAt}, ${applyAgeSeconds}s ago, past the ${SECRETS_APPLY_BOUND_SECONDS}s apply bound, and the process predates it`,
    dated,
  );
}

/** DB boundary: name + fingerprint strings on every row, or null (never guessed). */
function storedFingerprintRows(raw) {
  if (!Array.isArray(raw)) return null;
  const ok = raw.every(
    (r) => r && typeof r.name === 'string' && r.name !== '' && typeof r.fingerprint === 'string' && r.fingerprint !== '',
  );
  return ok ? raw.map((r) => ({ name: r.name, fingerprint: r.fingerprint })) : null;
}

/** applyStateOf said "not applied": drift is red; a file we could not read is not_checked. */
function syncVerdict(sync, stored, envPath) {
  if (sync.reason === 'out_of_sync') {
    const drifting = Array.isArray(sync.drifting) ? sync.drifting : [];
    return verdict(
      'fail',
      `out_of_sync — platform.env does not match the store for ${drifting.length} key(s): ${drifting.join(', ')}`,
      { stored, drifting, lastAppliedAt: sync.lastAppliedAt },
    );
  }
  if (sync.reason === 'target-missing') {
    return verdict('fail', 'stored secrets have never been rendered to platform.env', { stored, envPath });
  }
  return verdict('not_checked', 'could not read platform.env to compare it with the store', {
    reason: sync.reason || 'unknown',
  });
}

/**
 * errors:production — production errors the Sentry webhook has observed and
 * nobody has yet acted on (heal_log status `observed`; lib/heal/store.js is
 * the one definition of that table). KI #119 rung (a), 2026-10-24: the
 * webhook used to diagnose synchronously on the platform key and open a
 * GitHub issue on a frozen repository; it now only observes, and this red
 * is what hands the row to the surgeon rung (lib/medic/surgeon.js) under
 * the medic's budgets — or, when that rung is off or capped, to a human.
 * Evidence is the count, the oldest observation and a capped sample of
 * rows (id, file, error type, Sentry id). A heal_log that cannot be read is
 * not_checked, never pass. Sentry rows only (kind 'sentry'): the fixer's
 * ci rows are the ci:main-red case's, never this one's.
 */
async function probeProductionErrors(deps) {
  const healStore = require('../heal/store');
  let summary;
  try {
    summary = await healStore.observedSummary(deps.sql, { sample: healStore.OBSERVED_EVIDENCE_CAP, kind: healStore.HEAL_KIND_SENTRY });
  } catch (err) {
    return verdict('not_checked', 'could not read heal_log', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (summary.observed === 0) return verdict('pass', 'no observed production errors');
  const nowMs = deps.now instanceof Date ? deps.now.getTime() : Date.now();
  const oldestMinutes = summary.oldestObservedAt
    ? Math.max(0, Math.round((nowMs - summary.oldestObservedAt.getTime()) / 60000))
    : null;
  return verdict(
    'fail',
    `${summary.observed} observed production error(s) awaiting the surgeon${oldestMinutes === null ? '' : `, oldest ${oldestMinutes} min ago`}`,
    {
      observed: summary.observed,
      oldestObservedAt: summary.oldestObservedAt ? summary.oldestObservedAt.toISOString() : null,
      sampleCap: healStore.OBSERVED_EVIDENCE_CAP,
      rows: summary.rows.map((r) => ({ id: r.id, file: r.filePath, errorType: r.errorType, sentryId: r.sentryId })),
    },
  );
}

/**
 * ci:main-red — the latest COMPLETED run of the merge gate on main
 * concluded failure. KI #119 rung (a) part 2, 2026-10-24: this red is what
 * hands the run to the fixer rung (lib/medic/fixer.js) under the medic's
 * budgets — or, when that rung is off or capped, to a human. Read from
 * Gluecron's runs listing for the one workflow file (per-workflow, so the
 * 5-minute schedules cannot push the gate off page 1 — docs/handoff/
 * LEDGER.json watch-runs-listing-pagination) through the git-host client
 * the tick builds; GitHub-only auth is not_checked, GitHub main being
 * frozen. A cancelled / skipped / runner-restarted run did not judge the
 * code: not_checked, never pass. Evidence is the run (id, number, sha,
 * started / finished, event, conclusion); the failed step names come from
 * the run's logs, which the fixer reads — the probe reads no logs and
 * spends nothing. Requires: lib/medic/budget.js (the repo), lib/heal/
 * ci-run.js (the one reader of the listing).
 */
async function probeMainRed(deps) {
  const budget = require('./budget');
  const { MEDIC_HOST } = require('./propose');
  const client = deps.gluecron;
  if (!client || typeof client.resolveRepoAuth !== 'function' || typeof client.listWorkflowRuns !== 'function') {
    return verdict('not_checked', 'git host client cannot list workflow runs');
  }
  const repoCfg = budget.medicRepo(deps.env);
  if (!repoCfg.ok) return verdict('not_checked', repoCfg.reason);

  let auth;
  try {
    auth = await client.resolveRepoAuth(repoCfg.owner, repoCfg.repo, { host: MEDIC_HOST });
  } catch (err) {
    return verdict('not_checked', 'git host auth threw', { error: err instanceof Error ? err.message : String(err) });
  }
  if (!auth || !auth.token) return verdict('not_checked', `no git host auth: ${(auth && auth.error) || 'unknown'}`);
  if (auth.source !== 'gluecron') {
    return verdict('not_checked', `git host auth resolved to ${auth.source}; the merge gate runs on Gluecron`);
  }

  let res;
  try {
    res = await client.listWorkflowRuns(
      repoCfg.owner, repoCfg.repo,
      { workflow: MERGE_GATE_WORKFLOW_FILE, branch: MERGE_GATE_BRANCH, perPage: MERGE_GATE_RUNS_PAGE },
    );
  } catch (err) {
    return verdict('not_checked', 'runs API threw', { error: err instanceof Error ? err.message : String(err) });
  }
  if (!res || res.status !== 200) return verdict('not_checked', `runs API answered HTTP ${res && res.status}`);
  const runs = runsFromAnswer(res.data);
  if (!runs) return verdict('not_checked', 'runs answer has no run list');
  const pick = latestCompletedRun(runs, { branch: MERGE_GATE_BRANCH });
  if (!pick.run) return verdict('not_checked', pick.reason, { listed: runs.length });

  const run = pick.run;
  const evidence = {
    workflow: MERGE_GATE_WORKFLOW_FILE,
    runId: run.id,
    runNumber: run.runNumber,
    sha: run.sha,
    event: run.event,
    status: run.status,
    conclusion: run.conclusion,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    htmlUrl: run.htmlUrl,
  };
  const judged = classifyRun(run);
  const label = `run ${run.runNumber ?? run.id}${run.sha ? ` (${run.sha.slice(0, 12)})` : ''}`;
  if (judged.status === 'fail') return verdict('fail', `merge gate red on ${MERGE_GATE_BRANCH}: ${label} ${judged.reason}`, evidence);
  if (judged.status === 'pass') return verdict('pass', `merge gate green on ${MERGE_GATE_BRANCH}: ${label}`, evidence);
  return verdict('not_checked', `latest completed ${label} ${judged.reason}`, evidence);
}

/**
 * The board — ORDER IS THE ID LIST the status route and tests pin.
 * Adding a case here is the whole registration.
 */
const MEDIC_CASES = Object.freeze([
  Object.freeze({ id: 'platform:readiness', title: 'Deep health composite', probe: probeReadiness }),
  Object.freeze({ id: 'queue:drain', title: 'Scan queue drains', probe: probeQueueDrain }),
  Object.freeze({ id: 'worker:liveness', title: 'Worker claims queued work', probe: probeWorkerLiveness }),
  Object.freeze({ id: 'medic:heartbeat', title: 'Medic sweep cadence', probe: probeHeartbeat }),
  Object.freeze({ id: 'escalation:path', title: 'Escalation channel live', probe: probeEscalationPath }),
  Object.freeze({ id: 'secrets:apply-chain', title: 'Secrets panel delivery chain', probe: probeSecretsApplyChain }),
  Object.freeze({ id: 'errors:production', title: 'Observed production errors', probe: probeProductionErrors }),
  Object.freeze({ id: 'ci:main-red', title: 'Merge gate on main', probe: probeMainRed }),
]);

module.exports = {
  MEDIC_CASES,
  QUEUE_STUCK_MINUTES,
  HEARTBEAT_STALE_MINUTES,
  SECRETS_APPLY_WORST_CASE,
  secretsApplyBoundSeconds,
  SECRETS_APPLY_BOUND_SECONDS,
  MERGE_GATE_WORKFLOW_FILE,
  MERGE_GATE_BRANCH,
  MERGE_GATE_RUNS_PAGE,
};
