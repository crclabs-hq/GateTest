'use strict';
// Medic case registry — platform self-test probes (pure + DI, three-state).

const { runsFromAnswer, latestCompletedRun, classifyRun } = require('../heal/ci-run');
const { computePlatformHealth } = require('../platform-health');

const QUEUE_STUCK_MINUTES = 15;
const MERGE_GATE_WORKFLOW_FILE = 'ci.yml';
const MERGE_GATE_BRANCH = 'main';
const MERGE_GATE_RUNS_PAGE = 20;
const HEARTBEAT_STALE_MINUTES = 90;

// Keep in sync with tests/helpers/deploy-apply-waits.js (flock -w + TimeoutStopSec).
const SECRETS_APPLY_WORST_CASE = Object.freeze({ lockWaitSeconds: 1800, restartStopSeconds: 30 });
const secretsApplyBoundSeconds = (w) => w.lockWaitSeconds + w.restartStopSeconds;
const SECRETS_APPLY_BOUND_SECONDS = Math.ceil(secretsApplyBoundSeconds(SECRETS_APPLY_WORST_CASE));
const verdict = (status, reason, evidence) => ({ status, reason, evidence: evidence === undefined ? null : evidence });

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
  if (body.status === 'not-checked') {
    return verdict('not_checked', 'readiness not checked for: ' + (Array.isArray(body.notChecked) ? body.notChecked.join(', ') : 'unknown'), {
      notChecked: Array.isArray(body.notChecked) ? body.notChecked : [],
    });
  }
  if (health.healthNotes.includes('ai_unverified')) {
    return verdict('not_checked', 'required checks ok; ai unverified (no AI call recorded in the window)', { notes: health.healthNotes });
  }
  return verdict('pass', 'all required checks ok');
}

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
    return verdict('not_checked', 'could not read scan_queue', { error: err instanceof Error ? err.message : String(err) });
  }
  const queued = rows.length > 0 ? rows[0].queued || 0 : 0;
  const oldestSeconds = rows.length > 0 ? rows[0].oldest_seconds : null;
  if (queued === 0) return verdict('pass', 'queue empty');
  if (oldestSeconds !== null && oldestSeconds > QUEUE_STUCK_MINUTES * 60) {
    const last = rows[0].last_activity_seconds;
    if (typeof last === 'number' && last >= 0 && last <= QUEUE_STUCK_MINUTES * 60) {
      return verdict('pass', `backlog: ${queued} queued, oldest ${Math.round(oldestSeconds / 60)} min; worker draining (last activity ${last}s ago)`, { queued, oldestSeconds, lastActivitySeconds: last });
    }
    return verdict('fail', `oldest queued row waiting ${Math.round(oldestSeconds / 60)} min`, { queued, oldestSeconds });
  }
  return verdict('pass', `${queued} queued, oldest ${oldestSeconds ?? 0}s`, { queued, oldestSeconds });
}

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
    return verdict('not_checked', 'could not read scan_queue', { error: err instanceof Error ? err.message : String(err) });
  }
  const queued = rows.length > 0 ? rows[0].queued || 0 : 0;
  const lastClaimSeconds = rows.length > 0 ? rows[0].last_claim_seconds : null;
  if (queued === 0) return verdict('pass', 'idle — no queued work to prove the worker with');
  if (lastClaimSeconds === null || lastClaimSeconds > QUEUE_STUCK_MINUTES * 60) {
    return verdict('fail', 'queued work exists but nothing has claimed a row recently', { queued, lastClaimSeconds });
  }
  return verdict('pass', `worker active ${lastClaimSeconds}s ago with ${queued} queued`, { queued, lastClaimSeconds });
}

async function probeHeartbeat(deps) {
  let last;
  try {
    const rows = await deps.sql`SELECT started_at FROM medic_runs ORDER BY id DESC LIMIT 1 OFFSET 1`;
    last = rows.length > 0 ? new Date(rows[0].started_at) : null;
  } catch (err) {
    return verdict('not_checked', 'could not read medic_runs', { error: err instanceof Error ? err.message : String(err) });
  }
  if (!last) return verdict('pass', 'first recorded sweep');
  const ageMinutes = Math.round((deps.now.getTime() - last.getTime()) / 60000);
  return verdict(ageMinutes > HEARTBEAT_STALE_MINUTES ? 'fail' : 'pass', `previous sweep ${ageMinutes} min ago`, { ageMinutes });
}

async function probeEscalationPath(deps) {
  try {
    const { mailConfigured, mailProvider } = deps.mailTransport;
    if (mailConfigured(deps.env)) return verdict('pass', `escalation channel configured (${mailProvider(deps.env)})`);
    return verdict('fail', 'no escalation channel — mail transport unconfigured', { provider: mailProvider(deps.env) });
  } catch (err) {
    return verdict('not_checked', 'could not read mail transport config', { error: err instanceof Error ? err.message : String(err) });
  }
}

async function probeSecretsApplyChain(deps) {
  const fsImpl = deps.fs || require('node:fs');
  const secretsCrypto = deps.secretsCrypto || require('../secrets/crypto');
  const secretsMaterialize = deps.secretsMaterialize || require('../secrets/materialize');
  const { applyStateOf } = require('../secrets/panel');
  const { detectShadow } = require('../secrets/shadow');

  try {
    secretsCrypto.loadKeyring(deps.env);
  } catch (err) {
    return verdict('fail', 'master key not usable — owner step 2 of docs/ops/secrets-panel.md (GATETEST_SECRETS_MASTER_KEY)', { error: (err instanceof Error ? err.message : String(err)).slice(0, 160) });
  }

  const envPath = secretsMaterialize.unitEnvPath(deps.env);
  const envDir = envPath.slice(0, envPath.lastIndexOf('/'));
  let dirExists, fileExists;
  try {
    dirExists = fsImpl.existsSync(envDir);
    fileExists = fsImpl.existsSync(envPath);
  } catch (err) {
    return verdict('not_checked', 'could not read the unit-env path', { error: err instanceof Error ? err.message : String(err) });
  }
  if (!dirExists) {
    return verdict('fail', 'install-secrets.sh has never been run on this box — owner step 1 of docs/ops/secrets-panel.md', { missingDir: envDir });
  }

  let raw = [];
  try {
    raw = await deps.sql`SELECT name, fingerprint FROM platform_secrets ORDER BY name`;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!/platform_secrets|does not exist|42P01/i.test(message)) {
      return verdict('not_checked', 'could not read stored secrets', { error: message.slice(0, 160) });
    }
  }
  const rows = storedFingerprintRows(raw);
  if (!rows) return verdict('not_checked', 'platform_secrets answered an unrecognised row shape', { rows: Array.isArray(raw) ? raw.length : null });
  const stored = rows.length;
  if (!fileExists) {
    return stored > 0
      ? verdict('fail', 'stored secrets have never been rendered to platform.env', { stored, envPath })
      : verdict('pass', 'chain installed — nothing stored yet', { stored });
  }

  const sync = applyStateOf(rows, envPath, fsImpl);
  if (!sync.applied) return syncVerdict(sync, stored, envPath);

  const notRunning = rows
    .filter((r) => !detectShadow({ name: r.name, storedFingerprint: r.fingerprint, runtimeEnv: deps.env || {}, appEnv: null }).live)
    .map((r) => r.name);
  if (notRunning.length > 0) return notRunningVerdict(deps, notRunning, stored, sync.lastAppliedAt);
  return verdict('pass', stored > 0 ? `chain live — ${stored} stored, platform.env in sync, all running` : 'chain installed — nothing stored yet', { stored, lastAppliedAt: sync.lastAppliedAt });
}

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

function storedFingerprintRows(raw) {
  if (!Array.isArray(raw)) return null;
  const ok = raw.every((r) => r && typeof r.name === 'string' && r.name !== '' && typeof r.fingerprint === 'string' && r.fingerprint !== '');
  return ok ? raw.map((r) => ({ name: r.name, fingerprint: r.fingerprint })) : null;
}

function syncVerdict(sync, stored, envPath) {
  if (sync.reason === 'out_of_sync') {
    const drifting = Array.isArray(sync.drifting) ? sync.drifting : [];
    return verdict('fail', `out_of_sync — platform.env does not match the store for ${drifting.length} key(s): ${drifting.join(', ')}`, { stored, drifting, lastAppliedAt: sync.lastAppliedAt });
  }
  if (sync.reason === 'target-missing') return verdict('fail', 'stored secrets have never been rendered to platform.env', { stored, envPath });
  return verdict('not_checked', 'could not read platform.env to compare it with the store', { reason: sync.reason || 'unknown' });
}

async function probeProductionErrors(deps) {
  const healStore = require('../heal/store');
  let summary;
  try {
    summary = await healStore.observedSummary(deps.sql, { sample: healStore.OBSERVED_EVIDENCE_CAP, kind: healStore.HEAL_KIND_SENTRY });
  } catch (err) {
    return verdict('not_checked', 'could not read heal_log', { error: err instanceof Error ? err.message : String(err) });
  }
  if (summary.observed === 0) return verdict('pass', 'no observed production errors');
  const nowMs = deps.now instanceof Date ? deps.now.getTime() : Date.now();
  const oldestMinutes = summary.oldestObservedAt ? Math.max(0, Math.round((nowMs - summary.oldestObservedAt.getTime()) / 60000)) : null;
  return verdict('fail', `${summary.observed} observed production error(s) awaiting the surgeon${oldestMinutes === null ? '' : `, oldest ${oldestMinutes} min ago`}`, {
    observed: summary.observed,
    oldestObservedAt: summary.oldestObservedAt ? summary.oldestObservedAt.toISOString() : null,
    sampleCap: healStore.OBSERVED_EVIDENCE_CAP,
    rows: summary.rows.map((r) => ({ id: r.id, file: r.filePath, errorType: r.errorType, sentryId: r.sentryId })),
  });
}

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
    return verdict('not_checked', `git host auth resolved to ${auth.source}; the merge gate runs on Merjax`);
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
  MEDIC_CASES, QUEUE_STUCK_MINUTES, HEARTBEAT_STALE_MINUTES, SECRETS_APPLY_WORST_CASE,
  secretsApplyBoundSeconds, SECRETS_APPLY_BOUND_SECONDS, MERGE_GATE_WORKFLOW_FILE, MERGE_GATE_BRANCH, MERGE_GATE_RUNS_PAGE,
};
